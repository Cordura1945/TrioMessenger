import AuthenticationServices
import Network
import UIKit

/// Anmeldung mit Rückruf an http://127.0.0.1:<port><path> (z. B. „Sign in with ChatGPT“).
/// Die App öffnet die Anmeldeseite im System-Browserfenster und lauscht kurz auf dem
/// iPhone selbst (Loopback). Die Rückruf-Adresse geht an die Trio-Oberfläche, der
/// Server tauscht den Code – Tokens werden auf dem iPhone nicht gespeichert.
@MainActor
final class OAuthLoopback: NSObject, ASWebAuthenticationPresentationContextProviding {
    private var listener: NWListener?
    private var session: ASWebAuthenticationSession?
    private var completion: ((Result<URL, Error>) -> Void)?
    private var port: UInt16 = 1455
    private var path = "/auth/callback"

    struct Failure: LocalizedError {
        let errorDescription: String?
    }

    func start(url: URL, port: UInt16, path: String, completion: @escaping (Result<URL, Error>) -> Void) {
        cancel()
        self.completion = completion
        self.port = port
        self.path = path

        guard let nwPort = NWEndpoint.Port(rawValue: port) else {
            finish(.failure(Failure(errorDescription: "Ungültiger Port")))
            return
        }
        do {
            let parameters = NWParameters.tcp
            parameters.allowLocalEndpointReuse = true
            parameters.requiredLocalEndpoint = .hostPort(host: NWEndpoint.Host("127.0.0.1"), port: nwPort)
            let listener = try NWListener(using: parameters)
            listener.newConnectionHandler = { [weak self] connection in
                Task { @MainActor in self?.handle(connection) }
            }
            listener.stateUpdateHandler = { [weak self] state in
                if case .failed(let error) = state {
                    Task { @MainActor in self?.finish(.failure(error)) }
                }
            }
            listener.start(queue: .main)
            self.listener = listener
        } catch {
            finish(.failure(error))
            return
        }

        let session = ASWebAuthenticationSession(url: url, callbackURLScheme: "trio-oauth") { [weak self] _, error in
            Task { @MainActor in
                guard let self, self.completion != nil else { return }
                if let error {
                    let cancelled = (error as NSError).code == ASWebAuthenticationSessionError.Code.canceledLogin.rawValue
                    self.finish(.failure(Failure(errorDescription: cancelled ? "Anmeldung abgebrochen." : error.localizedDescription)))
                }
            }
        }
        session.presentationContextProvider = self
        session.prefersEphemeralWebBrowserSession = false
        self.session = session
        if !session.start() {
            finish(.failure(Failure(errorDescription: "Das Anmeldefenster konnte nicht geöffnet werden.")))
        }
    }

    func cancel() {
        completion = nil
        listener?.cancel()
        listener = nil
        session?.cancel()
        session = nil
    }

    private func handle(_ connection: NWConnection) {
        connection.start(queue: .main)
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, _, _ in
            Task { @MainActor in
                guard let self else { return }
                let request = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                let firstLine = request.components(separatedBy: "\r\n").first ?? ""
                let parts = firstLine.split(separator: " ")
                let target = parts.count > 1 ? String(parts[1]) : "/"
                let matches = target.hasPrefix(self.path)
                let body = """
                <!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
                <body style="font-family:-apple-system;text-align:center;padding:48px 24px">
                <h2>\(matches ? "Angemeldet ✓" : "Trio")</h2><p>Du kannst zurück zu Trio.</p></body>
                """
                let response = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
                connection.send(content: Data(response.utf8), completion: .contentProcessed { _ in connection.cancel() })
                if matches, let url = URL(string: "http://127.0.0.1:\(self.port)\(target)") {
                    self.finish(.success(url))
                }
            }
        }
    }

    private func finish(_ result: Result<URL, Error>) {
        guard let completion else { return }
        self.completion = nil
        listener?.cancel()
        listener = nil
        session?.cancel()
        session = nil
        completion(result)
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let windows = scenes.flatMap { $0.windows }
        return windows.first(where: { $0.isKeyWindow }) ?? windows.first ?? ASPresentationAnchor()
    }
}
