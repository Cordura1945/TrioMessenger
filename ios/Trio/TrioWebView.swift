import QuickLook
import SwiftUI
import UIKit
import WebKit

enum LoadPhase: Equatable {
    case loading
    case ready
    case failed(String)
}

/// Zeigt die Trio-Oberfläche vom Server an. Die Oberfläche kommt immer frisch vom Server,
/// neue Funktionen sind also ohne neue App-Version da. Nativ sind: Dateien öffnen und teilen,
/// Kamera/Fotos beim Hochladen, Links in Safari, Dialoge, Haptik.
struct TrioWebView: UIViewRepresentable {
    let url: URL
    @Binding var phase: LoadPhase
    let reloadCount: Int
    let resumeCount: Int

    func makeCoordinator() -> Coordinator {
        Coordinator(phase: $phase)
    }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []

        let content = WKUserContentController()
        content.addUserScript(WKUserScript(source: Self.bootstrapScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        content.add(WeakScriptHandler(context.coordinator), name: "trio")
        configuration.userContentController = content

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = .trioBackground
        webView.scrollView.backgroundColor = .trioBackground
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        // Die Seite selbst scrollt nie – nur der Verlauf in ihr. Verhindert Springen mit Tastatur.
        webView.scrollView.isScrollEnabled = false
        webView.scrollView.bounces = false
        webView.allowsBackForwardNavigationGestures = false
        webView.allowsLinkPreview = false
        #if DEBUG
        webView.isInspectable = true
        #endif

        let coordinator = context.coordinator
        coordinator.webView = webView
        coordinator.lastReload = reloadCount
        coordinator.lastResume = resumeCount
        coordinator.load(url)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        let coordinator = context.coordinator
        coordinator.phase = $phase
        if coordinator.currentURL != url || coordinator.lastReload != reloadCount {
            coordinator.lastReload = reloadCount
            coordinator.load(url)
        }
        if coordinator.lastResume != resumeCount {
            coordinator.lastResume = resumeCount
            coordinator.resume()
        }
    }

    /// Sagt der Oberfläche, dass sie in der App läuft (window.TRIO_NATIVE).
    static var bootstrapScript: String {
        let info = Bundle.main.infoDictionary
        let version = info?["CFBundleShortVersionString"] as? String ?? "0"
        let build = info?["CFBundleVersion"] as? String ?? "0"
        return """
        window.TRIO_NATIVE = {
          platform: 'ios', version: '\(version)', build: '\(build)', features: ['oauth', 'files'],
          post: function (message) { try { window.webkit.messageHandlers.trio.postMessage(message); } catch (e) {} }
        };
        (function () {
          var mark = function () { if (document.documentElement) document.documentElement.classList.add('native-ios'); };
          mark();
          document.addEventListener('DOMContentLoaded', mark);
        })();
        """
    }
}

@MainActor
final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandler {
    var phase: Binding<LoadPhase>
    weak var webView: WKWebView?
    var currentURL: URL?
    var lastReload = 0
    var lastResume = 0
    private var downloads: [ObjectIdentifier: URL] = [:]
    private var previewSource: PreviewSource?
    private let oauth = OAuthLoopback()

    init(phase: Binding<LoadPhase>) {
        self.phase = phase
    }

    func load(_ url: URL) {
        currentURL = url
        setPhase(.loading)
        webView?.load(URLRequest(url: url, cachePolicy: .reloadRevalidatingCacheData))
    }

    /// App kommt wieder in den Vordergrund: Oberfläche darf sofort neu verbinden.
    func resume() {
        webView?.evaluateJavaScript("window.dispatchEvent(new Event('trio:resume'))", completionHandler: nil)
    }

    private func setPhase(_ value: LoadPhase) {
        let binding = phase
        DispatchQueue.main.async {
            if binding.wrappedValue != value { binding.wrappedValue = value }
        }
    }

    // MARK: Navigation

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if navigationAction.shouldPerformDownload {
            decisionHandler(.download)
            return
        }
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        // Neues Fenster (target=_blank, window.open): erledigt createWebViewWith.
        guard let target = navigationAction.targetFrame else {
            decisionHandler(.allow)
            return
        }
        // Eingebettete Rahmen (z. B. Vorschau von HTML-Dateien) dürfen alles laden.
        if !target.isMainFrame {
            decisionHandler(.allow)
            return
        }
        let scheme = url.scheme?.lowercased() ?? ""
        if isAppURL(url) || ["about", "blob", "data"].contains(scheme) {
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
            openExternally(url)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        guard navigationResponse.isForMainFrame else {
            decisionHandler(.allow)
            return
        }
        if let http = navigationResponse.response as? HTTPURLResponse,
           let disposition = http.value(forHTTPHeaderField: "Content-Disposition"),
           disposition.lowercased().hasPrefix("attachment") {
            decisionHandler(.download)
            return
        }
        decisionHandler(navigationResponse.canShowMIMEType ? .allow : .download)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        setPhase(.ready)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        fail(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        fail(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }

    private func fail(_ error: Error) {
        let nsError = error as NSError
        // Abgebrochen oder in einen Download umgewandelt: kein Fehler.
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled { return }
        if nsError.domain == "WebKitErrorDomain" && nsError.code == 102 { return }
        setPhase(.failed(nsError.localizedDescription))
    }

    // MARK: Fenster und Dialoge

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            openNewWindow(url)
        }
        return nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        show(alert) { completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Abbrechen", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        show(alert) { completionHandler(false) }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
        alert.addTextField { field in field.text = defaultText }
        alert.addAction(UIAlertAction(title: "Abbrechen", style: .cancel) { _ in completionHandler(nil) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { [weak alert] _ in
            completionHandler(alert?.textFields?.first?.text)
        })
        show(alert) { completionHandler(nil) }
    }

    // MARK: Nachrichten aus der Oberfläche (window.TRIO_NATIVE.post)

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
        switch type {
        case "haptic":
            let style: UIImpactFeedbackGenerator.FeedbackStyle = (body["style"] as? String) == "heavy" ? .heavy : .light
            UIImpactFeedbackGenerator(style: style).impactOccurred()
        case "open":
            if let string = body["url"] as? String, let url = URL(string: string) {
                openNewWindow(url)
            }
        case "share":
            if let text = body["text"] as? String {
                share([text])
            }
        case "oauth":
            guard let string = body["url"] as? String, let url = URL(string: string), url.scheme == "https" else { return }
            let port = (body["port"] as? NSNumber)?.uint16Value ?? 1455
            let path = body["path"] as? String ?? "/auth/callback"
            oauth.start(url: url, port: port, path: path) { [weak self] result in
                switch result {
                case .success(let callback): self?.dispatch("trio:oauth", ["url": callback.absoluteString])
                case .failure(let error): self?.dispatch("trio:oauth", ["error": error.localizedDescription])
                }
            }
        default:
            break
        }
    }

    /// Schickt ein Ereignis an die Oberfläche (window.addEventListener(name, …)).
    private func dispatch(_ name: String, _ detail: [String: String]) {
        guard let data = try? JSONSerialization.data(withJSONObject: detail),
              let json = String(data: data, encoding: .utf8) else { return }
        webView?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('\(name)', { detail: \(json) }))", completionHandler: nil)
    }

    // MARK: Downloads → Vorschau mit Teilen-Knopf

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let folder = FileManager.default.temporaryDirectory
            .appendingPathComponent("Downloads", isDirectory: true)
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let name = suggestedFilename.isEmpty ? "Datei" : suggestedFilename
            let target = folder.appendingPathComponent(name)
            downloads[ObjectIdentifier(download)] = target
            completionHandler(target)
        } catch {
            completionHandler(nil)
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let url = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
        preview(url)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloads.removeValue(forKey: ObjectIdentifier(download))
        let alert = UIAlertController(title: "Download fehlgeschlagen", message: error.localizedDescription, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default))
        show(alert) {}
    }

    // MARK: Hilfen

    private func isAppURL(_ url: URL) -> Bool {
        guard let host = url.host(), let appHost = currentURL?.host() else { return false }
        let scheme = url.scheme?.lowercased()
        return host == appHost && (scheme == "https" || scheme == "http")
    }

    /// Links aus der App: eigene Dateien als Vorschau, alles andere in Safari.
    private func openNewWindow(_ url: URL) {
        if isAppURL(url), let webView {
            webView.startDownload(using: URLRequest(url: url)) { [weak self] download in
                download.delegate = self
            }
        } else {
            openExternally(url)
        }
    }

    private func openExternally(_ url: URL) {
        let allowed = ["http", "https", "mailto", "tel", "sms", "facetime", "maps"]
        guard let scheme = url.scheme?.lowercased(), allowed.contains(scheme) else { return }
        UIApplication.shared.open(url)
    }

    private func preview(_ url: URL) {
        let source = PreviewSource(url: url)
        previewSource = source
        let controller = QLPreviewController()
        controller.dataSource = source
        show(controller) {}
    }

    private func share(_ items: [Any]) {
        let controller = UIActivityViewController(activityItems: items, applicationActivities: nil)
        controller.popoverPresentationController?.sourceView = webView
        show(controller) {}
    }

    private func show(_ controller: UIViewController, orElse fallback: () -> Void) {
        guard let presenter = Self.topViewController() else {
            fallback()
            return
        }
        presenter.present(controller, animated: true)
    }

    private static func topViewController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let windows = scenes.flatMap { $0.windows }
        let window = windows.first(where: { $0.isKeyWindow }) ?? windows.first
        var top = window?.rootViewController
        while let presented = top?.presentedViewController {
            top = presented
        }
        return top
    }
}

/// Verhindert einen Speicher-Kreis zwischen WebView und Coordinator.
@MainActor
final class WeakScriptHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?

    init(_ target: WKScriptMessageHandler) {
        self.target = target
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

@MainActor
final class PreviewSource: NSObject, QLPreviewControllerDataSource {
    let url: URL

    init(url: URL) {
        self.url = url
    }

    func numberOfPreviewItems(in controller: QLPreviewController) -> Int {
        1
    }

    func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
        url as NSURL
    }
}
