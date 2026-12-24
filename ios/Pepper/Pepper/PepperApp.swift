import SwiftUI
import UserNotifications

@main
struct PepperApp: App {
    @UIApplicationDelegateAdaptor(PickupNotifications.self) private var notifications
    @StateObject private var browser = PepperBrowserModel()
    @StateObject private var healthBridge = PepperHealthBridgeStore()

    var body: some Scene {
        WindowGroup {
            PepperRootView(browser: browser, healthBridge: healthBridge)
                .preferredColorScheme(.light)
        }
    }
}

@MainActor
final class PickupNotifications: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    static weak var browser: PepperBrowserModel?
    private static var requestedSession: String?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    static func register(browser: PepperBrowserModel, requestPermission: Bool) async {
        self.browser = browser
        let center = UNUserNotificationCenter.current()
        do {
            let session = try await browser.currentPepperSessionToken()
            if requestPermission {
                guard try await center.requestAuthorization(options: [.alert, .sound]) else {
                    status("Allow notifications for Pepper in iPhone Settings.")
                    return
                }
            } else {
                let settings = await center.notificationSettings()
                guard settings.authorizationStatus == .authorized else { return }
            }
            guard session == (try await browser.currentPepperSessionToken()) else { return }
            requestedSession = session
            UIApplication.shared.registerForRemoteNotifications()
        } catch { status("Unlock Pepper and try enabling alerts again.") }
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        guard let session = Self.requestedSession, let browser = Self.browser else { return }
        Self.requestedSession = nil
        Task {
            do {
                guard try await browser.currentPepperSessionToken() == session else { return }
                var request = URLRequest(url: PepperConfiguration.familyAPIURL, timeoutInterval: 15)
                request.httpMethod = "POST"
                request.setValue(session, forHTTPHeaderField: "x-pepper-session")
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                request.setValue(PepperConfiguration.supabaseAnonKey, forHTTPHeaderField: "apikey")
                request.setValue("Bearer " + PepperConfiguration.supabaseAnonKey, forHTTPHeaderField: "Authorization")
                request.httpBody = try JSONEncoder().encode([
                    "action": "pickup_device",
                    "token": deviceToken.map { String(format: "%02x", $0) }.joined()
                ])
                let (data, response) = try await URLSession.shared.data(for: request)
                struct Result: Decodable { let ok: Bool; let configured: Bool }
                let result = try JSONDecoder().decode(Result.self, from: data)
                guard (response as? HTTPURLResponse)?.statusCode == 200, result.ok else { throw URLError(.badServerResponse) }
                Self.status(result.configured ? "Registered for school pickup alerts." : "Device registered. Push delivery is not configured yet.")
            } catch { Self.status("Couldn’t register alerts. Retry from Connections.") }
        }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Self.requestedSession = nil
        Self.status("Apple notification registration failed. Retry from Connections.")
    }

    private static func status(_ message: String) {
        browser?.webView?.callAsyncJavaScript(
            "window.dispatchEvent(new CustomEvent('pepper:pickup-registration',{detail:message}))",
            arguments: ["message": message], in: nil, in: .page, completionHandler: nil)
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        await MainActor.run { Self.browser?.webView?.evaluateJavaScript("window.dispatchEvent(new Event('pepper:pickup'))") }
        return [.banner, .sound]
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        await MainActor.run { Self.browser?.webView?.evaluateJavaScript("window.dispatchEvent(new Event('pepper:open-pickup'))") }
    }
}

private struct PepperRootView: View {
    @Environment(\.scenePhase) private var scenePhase
    @ObservedObject var browser: PepperBrowserModel
    @ObservedObject var healthBridge: PepperHealthBridgeStore

    var body: some View {
        ZStack {
            Color.pepperPorcelain
                .ignoresSafeArea()

            PepperWebView(browser: browser)
                .ignoresSafeArea(.container, edges: .bottom)

            if browser.isLoading && !browser.isBiometricLocked {
                ProgressView()
                    .controlSize(.large)
                    .tint(.pepperRiviera)
                    .padding(24)
                    .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 18))
                    .accessibilityLabel("Loading Pepper")
            }

            if let message = browser.errorMessage {
                VStack(spacing: 16) {
                    Image(systemName: "wifi.exclamationmark")
                        .font(.system(size: 30, weight: .medium))
                        .foregroundStyle(Color.pepperMediterranean)

                    Text("Pepper could not connect")
                        .font(.system(.title3, design: .serif, weight: .semibold))
                        .foregroundStyle(Color.pepperInk)

                    Text(message)
                        .font(.subheadline)
                        .multilineTextAlignment(.center)
                        .foregroundStyle(Color.pepperSoftInk)

                    Button("Try Again") {
                        browser.reload()
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(.pepperMediterranean)
                }
                .padding(28)
                .frame(maxWidth: 340)
                .background(Color.pepperPorcelain, in: RoundedRectangle(cornerRadius: 20))
                .overlay {
                    RoundedRectangle(cornerRadius: 20)
                        .stroke(Color.pepperCiel, lineWidth: 1)
                }
                    .padding(24)
            }

            if browser.isBiometricLocked {
                PepperFaceIDLockView(browser: browser)
                    .transition(.opacity)
                    .zIndex(2)
            }
        }
        .task {
            await browser.unlockWithFaceID()
        }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .active:
                Task { await browser.unlockWithFaceID() }
            case .background:
                browser.lockForBackground()
            case .inactive:
                break
            @unknown default:
                break
            }
        }
        .alert("Use Face ID for Pepper?", isPresented: $browser.showsBiometricOffer) {
            Button("Not Now", role: .cancel) {
                browser.declineFaceIDOffer()
            }
            Button("Use Face ID") {
                Task { await browser.enableFaceID() }
            }
        } message: {
            Text("Unlock \(browser.biometricMemberName)'s private day without entering a PIN on this iPhone.")
        }
        .sheet(isPresented: $browser.showsHealthBridge) {
            PepperHealthBridgeView(store: healthBridge, browser: browser)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
    }
}

private struct PepperFaceIDLockView: View {
    @ObservedObject var browser: PepperBrowserModel

    var body: some View {
        ZStack {
            Color.pepperPorcelain
                .ignoresSafeArea()

            VStack(spacing: 18) {
                Image(systemName: "faceid")
                    .font(.system(size: 52, weight: .regular))
                    .foregroundStyle(Color.pepperPeriwinkle)
                    .accessibilityHidden(true)

                VStack(spacing: 8) {
                    Text("Pepper is locked")
                        .font(.system(.title, design: .serif, weight: .semibold))
                        .foregroundStyle(Color.pepperInk)

                    Text("Unlock \(browser.biometricMemberName)'s private day.")
                        .font(.body)
                        .multilineTextAlignment(.center)
                        .foregroundStyle(Color.pepperSoftInk)
                }

                if let message = browser.biometricErrorMessage {
                    Text(message)
                        .font(.footnote)
                        .multilineTextAlignment(.center)
                        .foregroundStyle(Color.pepperSoftInk)
                        .padding(.horizontal, 8)
                }

                Button {
                    Task { await browser.unlockWithFaceID() }
                } label: {
                    Label(
                        browser.isBiometricBusy ? "Checking Face ID" : "Unlock with Face ID",
                        systemImage: "faceid"
                    )
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .tint(.pepperPeriwinkle)
                .disabled(browser.isBiometricBusy)

                Button("Use PIN instead") {
                    browser.usePINInstead()
                }
                .buttonStyle(.plain)
                .foregroundStyle(Color.pepperSage)
                .disabled(browser.isBiometricBusy)
            }
            .padding(28)
            .frame(maxWidth: 380)
            .padding(24)
        }
        .accessibilityElement(children: .contain)
    }
}

extension Color {
    static let pepperPorcelain = Color(red: 247 / 255, green: 244 / 255, blue: 238 / 255)
    static let pepperCiel = Color(red: 200 / 255, green: 220 / 255, blue: 232 / 255)
    static let pepperRiviera = Color(red: 110 / 255, green: 157 / 255, blue: 183 / 255)
    static let pepperMediterranean = Color(red: 63 / 255, green: 113 / 255, blue: 141 / 255)
    static let pepperInk = Color(red: 23 / 255, green: 36 / 255, blue: 50 / 255)
    static let pepperSoftInk = Color(red: 93 / 255, green: 104 / 255, blue: 114 / 255)
    static let pepperPeriwinkle = Color(red: 105 / 255, green: 112 / 255, blue: 174 / 255)
    static let pepperSage = Color(red: 84 / 255, green: 119 / 255, blue: 97 / 255)
    static let pepperHealthMist = Color(red: 244 / 255, green: 246 / 255, blue: 242 / 255)
}
