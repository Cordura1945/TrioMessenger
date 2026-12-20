import SwiftUI

struct ContentView: View {
    @State private var serverURL = AppConfig.serverURL
    @State private var phase: LoadPhase = .loading
    @State private var reloadCount = 0
    @State private var resumeCount = 0
    @State private var showServerSheet = false
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        ZStack {
            Color.trioBackground.ignoresSafeArea()

            TrioWebView(url: serverURL, phase: $phase, reloadCount: reloadCount, resumeCount: resumeCount)
                .ignoresSafeArea()
                .opacity(phase == .ready ? 1 : 0)

            switch phase {
            case .loading:
                SplashView()
            case .failed(let message):
                FailureView(
                    message: message,
                    server: serverURL.host() ?? serverURL.absoluteString,
                    retry: retry,
                    changeServer: { showServerSheet = true }
                )
            case .ready:
                EmptyView()
            }
        }
        .preferredColorScheme(.dark)
        .sheet(isPresented: $showServerSheet) {
            ServerSheet(current: serverURL) { url in
                AppConfig.serverURL = url
                serverURL = url
                retry()
            }
        }
        .onChange(of: scenePhase) { _, newPhase in
            guard newPhase == .active else { return }
            if case .failed = phase {
                retry()
            } else {
                resumeCount += 1
            }
        }
    }

    private func retry() {
        phase = .loading
        reloadCount += 1
    }
}

struct TrioLogo: View {
    var body: some View {
        GeometryReader { geometry in
            let s = min(geometry.size.width, geometry.size.height) / 180
            ZStack {
                circle(x: 68, y: 68, color: Color(red: 239.0 / 255, green: 154.0 / 255, blue: 116.0 / 255), opacity: 1, scale: s)
                circle(x: 114, y: 68, color: Color(red: 167.0 / 255, green: 176.0 / 255, blue: 255.0 / 255), opacity: 0.9, scale: s)
                circle(x: 91, y: 110, color: Color(red: 95.0 / 255, green: 212.0 / 255, blue: 176.0 / 255), opacity: 0.9, scale: s)
            }
        }
        .aspectRatio(1, contentMode: .fit)
    }

    private func circle(x: CGFloat, y: CGFloat, color: Color, opacity: Double, scale: CGFloat) -> some View {
        Circle()
            .fill(color.opacity(opacity))
            .frame(width: 76 * scale, height: 76 * scale)
            .position(x: x * scale, y: y * scale)
    }
}

struct SplashView: View {
    var body: some View {
        VStack(spacing: 24) {
            TrioLogo().frame(width: 96, height: 96)
            ProgressView().tint(.white.opacity(0.7))
        }
    }
}

struct FailureView: View {
    let message: String
    let server: String
    let retry: () -> Void
    let changeServer: () -> Void

    var body: some View {
        VStack(spacing: 14) {
            TrioLogo().frame(width: 72, height: 72).opacity(0.85)
            Text("Keine Verbindung zu Trio")
                .font(.title3.weight(.semibold))
            Text(message)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Text(server)
                .font(.footnote.monospaced())
                .foregroundStyle(.secondary)
            Button(action: retry) {
                Text("Erneut versuchen")
                    .fontWeight(.semibold)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 6)
            }
            .buttonStyle(.borderedProminent)
            .tint(.trioAccent)
            .foregroundStyle(Color.trioBackground)
            .padding(.top, 8)
            Button("Server-Adresse ändern", action: changeServer)
                .font(.footnote)
                .tint(.trioAccent)
        }
        .padding(32)
        .frame(maxWidth: 420)
    }
}

struct ServerSheet: View {
    let current: URL
    let onSave: (URL) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var invalid = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("https://…", text: $text)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                } header: {
                    Text("Adresse deines Trio-Servers")
                } footer: {
                    Text(invalid ? "Bitte eine https-Adresse eingeben." : "Standard: \(AppConfig.defaultServer.host() ?? "")")
                }
                Section {
                    Button("Standard wiederherstellen") {
                        text = AppConfig.defaultServer.absoluteString
                        invalid = false
                    }
                }
            }
            .navigationTitle("Server")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Abbrechen") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Sichern") {
                        if let url = AppConfig.normalize(text) {
                            onSave(url)
                            dismiss()
                        } else {
                            invalid = true
                        }
                    }
                }
            }
            .onAppear { text = current.absoluteString }
        }
    }
}
