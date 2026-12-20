import SwiftUI

@main
struct TrioApp: App {
    var body: some Scene {
        WindowGroup {
            ContentView()
        }
    }
}

extension Color {
    static let trioBackground = Color(red: 17.0 / 255, green: 20.0 / 255, blue: 27.0 / 255)
    static let trioAccent = Color(red: 167.0 / 255, green: 176.0 / 255, blue: 255.0 / 255)
}

extension UIColor {
    static let trioBackground = UIColor(red: 17.0 / 255, green: 20.0 / 255, blue: 27.0 / 255, alpha: 1)
}
