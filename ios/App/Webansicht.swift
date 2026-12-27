import UIKit
import WebKit

/// Zeigt Ligamonitor bildschirmfüllend. Alle Funktionen kommen von der Website,
/// Änderungen dort erscheinen hier ohne neuen App-Build.
///
/// Die App ergänzt nur, was eine Website nicht kann: Startbild, Herunterziehen
/// zum Neuladen, Hinweis ohne Verbindung, fremde Links in Safari.
final class Webansicht: UIViewController {
    /// Nach so langer Pause wird beim Zurückkehren neu geladen.
    private static let veraltetNach: TimeInterval = 30 * 60

    private let start: URL
    private let webView: WKWebView
    private let neuladen = UIRefreshControl()
    private let startbild = UIView()
    private let keineVerbindung = UIContentUnavailableView(configuration: .empty())
    private var pausiertSeit: Date?

    init() {
        var start = URL(string: "https://kb-insides.vercel.app/")!
        #if DEBUG
        // Zum Testen: SIMCTL_CHILD_START_URL=… xcrun simctl launch …
        if let test = ProcessInfo.processInfo.environment["START_URL"].flatMap(URL.init) {
            start = test
        }
        #endif
        self.start = start

        let einstellungen = WKWebViewConfiguration()
        // Daran erkennt die Website die App (siehe app/login/page.tsx).
        einstellungen.applicationNameForUserAgent = "LigamonitorApp/1.0"
        webView = WKWebView(frame: .zero, configuration: einstellungen)
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("nicht verwendet") }

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override func viewDidLoad() {
        super.viewDidLoad()
        let dunkel = UIColor(named: "Startfarbe")
        view.backgroundColor = dunkel

        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.allowsLinkPreview = false
        webView.isOpaque = false
        webView.backgroundColor = dunkel
        webView.underPageBackgroundColor = dunkel
        // Den Abstand zum unteren Rand hält die Website selbst (safe-area-inset).
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.alwaysBounceVertical = true
        #if DEBUG
        webView.isInspectable = true
        #endif

        neuladen.tintColor = .white
        neuladen.addAction(UIAction { [weak self] _ in self?.laden() }, for: .valueChanged)
        webView.scrollView.refreshControl = neuladen

        // Oben unter der Statusleiste, unten bis an den Rand (Tab-Leiste der Website).
        einfuegen(webView, obenAn: view.safeAreaLayoutGuide.topAnchor)
        baueStartbild(farbe: dunkel)
        baueHinweis(farbe: dunkel)

        let zentrale = NotificationCenter.default
        zentrale.addObserver(
            self, selector: #selector(pausiert),
            name: UIApplication.didEnterBackgroundNotification, object: nil)
        zentrale.addObserver(
            self, selector: #selector(zurueck),
            name: UIApplication.willEnterForegroundNotification, object: nil)

        laden()
    }

    // MARK: Laden

    private func laden() {
        // Nach einem Fehler beim ersten Laden gibt es noch keine Seite zum Neuladen.
        if webView.url == nil || webView.backForwardList.currentItem == nil {
            webView.load(URLRequest(url: start, timeoutInterval: 20))
        } else {
            webView.reload()
        }
    }

    private func geladen() {
        neuladen.endRefreshing()
        keineVerbindung.isHidden = true
        guard !startbild.isHidden else { return }
        UIView.animate(withDuration: 0.2) {
            self.startbild.alpha = 0
        } completion: { _ in
            self.startbild.isHidden = true
        }
    }

    private func fehlgeschlagen(_ error: Error) {
        neuladen.endRefreshing()
        let fehler = error as NSError
        // Kein echter Fehler: durch eine neue Navigation ersetzt oder nach Safari gegeben.
        if fehler.domain == NSURLErrorDomain && fehler.code == NSURLErrorCancelled { return }
        if fehler.domain == "WebKitErrorDomain" && fehler.code == 102 { return }
        startbild.isHidden = true
        keineVerbindung.isHidden = false
    }

    @objc private func pausiert() { pausiertSeit = Date() }

    @objc private func zurueck() {
        let veraltet = pausiertSeit.map { Date().timeIntervalSince($0) > Self.veraltetNach } ?? false
        if veraltet || !keineVerbindung.isHidden { laden() }
    }

    // MARK: Aufbau

    private func einfuegen(_ ansicht: UIView, obenAn oben: NSLayoutYAxisAnchor) {
        ansicht.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(ansicht)
        NSLayoutConstraint.activate([
            ansicht.topAnchor.constraint(equalTo: oben),
            ansicht.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            ansicht.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            ansicht.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
    }

    /// Setzt den Startbildschirm fort, bis die erste Seite steht.
    private func baueStartbild(farbe: UIColor?) {
        startbild.backgroundColor = farbe
        einfuegen(startbild, obenAn: view.topAnchor)

        let logo = UIImageView(image: UIImage(named: "Startlogo"))
        let lader = UIActivityIndicatorView(style: .medium)
        lader.color = .white
        lader.startAnimating()
        for teil in [logo, lader] {
            teil.translatesAutoresizingMaskIntoConstraints = false
            startbild.addSubview(teil)
            teil.centerXAnchor.constraint(equalTo: startbild.centerXAnchor).isActive = true
        }
        NSLayoutConstraint.activate([
            logo.centerYAnchor.constraint(equalTo: startbild.centerYAnchor),
            lader.topAnchor.constraint(equalTo: logo.bottomAnchor, constant: 32),
        ])
    }

    private func baueHinweis(farbe: UIColor?) {
        var inhalt = UIContentUnavailableConfiguration.empty()
        inhalt.image = UIImage(systemName: "wifi.slash")
        inhalt.text = "Keine Verbindung"
        inhalt.secondaryText = "Ligamonitor ist gerade nicht erreichbar. Prüfe dein Internet und versuche es noch einmal."
        inhalt.button = .filled()
        inhalt.button.title = "Erneut versuchen"
        inhalt.button.baseBackgroundColor = UIColor(red: 1, green: 0.29, blue: 0, alpha: 1)
        inhalt.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.laden() }
        keineVerbindung.configuration = inhalt
        keineVerbindung.overrideUserInterfaceStyle = .dark
        keineVerbindung.backgroundColor = farbe
        keineVerbindung.isHidden = true
        einfuegen(keineVerbindung, obenAn: view.topAnchor)
    }
}

// MARK: - Navigation

extension Webansicht: WKNavigationDelegate {
    private func istEigene(_ url: URL) -> Bool {
        url.scheme == "about" || url.host() == start.host()
    }

    func webView(
        _ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction
    ) async -> WKNavigationActionPolicy {
        guard let url = navigationAction.request.url else { return .cancel }
        if navigationAction.targetFrame?.isMainFrame == false || istEigene(url) { return .allow }
        // Fremde Seiten nie in der App öffnen: dort fehlen Adresszeile und Zurück.
        if ["https", "http", "mailto", "tel"].contains(url.scheme ?? "") {
            await UIApplication.shared.open(url)
        }
        return .cancel
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { geladen() }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        fehlgeschlagen(error)
    }

    func webView(
        _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: Error
    ) {
        fehlgeschlagen(error)
    }

    /// iOS beendet die Webansicht bei wenig Speicher, sie bliebe sonst leer.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { laden() }
}

// MARK: - Neue Fenster und Rückfragen der Website

extension Webansicht: WKUIDelegate {
    func webView(
        _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        // Hier kommen nur eigene Seiten an, fremde gehen vorher an Safari.
        webView.load(navigationAction.request)
        return nil
    }

    func webView(
        _ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo
    ) async {
        _ = await frage(message, abbrechen: false)
    }

    func webView(
        _ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo
    ) async -> Bool {
        await frage(message, abbrechen: true)
    }

    private func frage(_ text: String, abbrechen: Bool) async -> Bool {
        await withCheckedContinuation { antwort in
            let dialog = UIAlertController(title: nil, message: text, preferredStyle: .alert)
            if abbrechen {
                dialog.addAction(UIAlertAction(title: "Abbrechen", style: .cancel) { _ in
                    antwort.resume(returning: false)
                })
            }
            dialog.addAction(UIAlertAction(title: "OK", style: .default) { _ in
                antwort.resume(returning: true)
            })
            present(dialog, animated: true)
        }
    }
}
