import SwiftUI

@main
struct TrioApp: App {
    var body: some Scene {
        WindowGroup {
            ContentView()
        }
    }
}

// Farben wie in der Trio-Oberfläche, je nach Hell/Dunkel des iPhones.
extension UIColor {
    static let trioBackground = UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 23.0 / 255, green: 26.0 / 255, blue: 34.0 / 255, alpha: 1)
            : UIColor.white
    }
    static let trioAccent = UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 167.0 / 255, green: 176.0 / 255, blue: 255.0 / 255, alpha: 1)
            : UIColor(red: 91.0 / 255, green: 98.0 / 255, blue: 214.0 / 255, alpha: 1)
    }
}

extension Color {
    static let trioBackground = Color(uiColor: .trioBackground)
    static let trioAccent = Color(uiColor: .trioAccent)
}
