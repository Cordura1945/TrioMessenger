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
        Image("Logo")
            .resizable()
            .aspectRatio(1, contentMode: .fit)
            .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
            .shadow(color: .black.opacity(0.25), radius: 10, y: 4)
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
            .foregroundStyle(Color(uiColor: .systemBackground))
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
