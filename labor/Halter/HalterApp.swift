import SwiftUI

/// Leere App: Xcode verlangt für einen UI-Test eine eigene. Gesteuert wird die App aus der IPA.
@main
struct HalterApp: App {
    var body: some Scene { WindowGroup { EmptyView() } }
}
