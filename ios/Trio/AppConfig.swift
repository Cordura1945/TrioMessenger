import Foundation

/// Adresse des Trio-Servers. Standard ist der eigene Cloudflare-Worker;
/// in der App änderbar (Fehlerbildschirm → „Server-Adresse ändern“)
/// und für Tests per Startargument: -serverURL https://…
enum AppConfig {
    static let defaultServer = URL(string: "https://trio-chat.iphone5-florian.workers.dev")!
    private static let key = "serverURL"

    static var serverURL: URL {
        get { UserDefaults.standard.string(forKey: key).flatMap(normalize) ?? defaultServer }
        set { UserDefaults.standard.set(newValue.absoluteString, forKey: key) }
    }

    /// Nimmt „trio.example.dev“ oder eine volle Adresse an. Nur https (http nur für localhost).
    static func normalize(_ raw: String) -> URL? {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        if !text.contains("://") { text = "https://" + text }
        guard var components = URLComponents(string: text),
              let host = components.host, !host.isEmpty,
              let scheme = components.scheme?.lowercased()
        else { return nil }
        let isLocal = host == "localhost" || host == "127.0.0.1"
        guard scheme == "https" || (scheme == "http" && isLocal) else { return nil }
        components.scheme = scheme
        components.path = ""
        components.query = nil
        components.fragment = nil
        return components.url
    }
}
