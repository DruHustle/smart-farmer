import UIKit

// Disposable local input only. No network, account, storage or product code.
@main
final class FixtureApp: UIResponder, UIApplicationDelegate {
    var window: UIWindow?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {
        let window = UIWindow(frame: UIScreen.main.bounds)
        window.rootViewController = FixtureRoot()
        window.makeKeyAndVisible()
        self.window = window
        return true
    }
}

final class FixtureRoot: UIViewController {
    private let completed = UILabel()
    private var count = 0

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        let title = UILabel()
        title.text = "Keyboard transition fixture"
        title.font = .preferredFont(forTextStyle: .headline)
        title.numberOfLines = 0
        let open = UIButton(type: .system)
        open.setTitle("Open synthetic form", for: .normal)
        open.accessibilityIdentifier = "fixture-open"
        open.addTarget(self, action: #selector(openForm), for: .touchUpInside)
        completed.text = "Completed: 0"
        completed.accessibilityIdentifier = "fixture-completed"
        let stack = UIStackView(arrangedSubviews: [title, open, completed])
        stack.axis = .vertical
        stack.spacing = 24
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -24),
            stack.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 28),
            open.heightAnchor.constraint(equalToConstant: 48)
        ])
    }

    @objc private func openForm() {
        let form = FixtureForm()
        form.modalPresentationStyle = .pageSheet
        form.sheetPresentationController?.detents = [.large()]
        form.onSave = { [weak self] in
            guard let self = self else { return }
            self.count += 1
            self.completed.text = "Completed: \(self.count)"
        }
        present(form, animated: true)
    }
}

final class FixtureForm: UIViewController {
    var onSave: (() -> Void)?
    private let titleField = UITextField()
    private let bodyField = UITextView()
    private let keyboardState = UILabel()

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        let heading = UILabel()
        heading.text = "Synthetic record"
        heading.font = .preferredFont(forTextStyle: .headline)
        keyboardState.text = "Keyboard hidden"
        keyboardState.accessibilityIdentifier = "fixture-keyboard-state"
        NotificationCenter.default.addObserver(self, selector: #selector(keyboardShown(_:)), name: UIResponder.keyboardDidShowNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(keyboardHidden(_:)), name: UIResponder.keyboardDidHideNotification, object: nil)
        titleField.placeholder = "Title"
        titleField.accessibilityIdentifier = "fixture-title"
        titleField.borderStyle = .roundedRect
        titleField.autocorrectionType = .no
        titleField.autocapitalizationType = .none
        bodyField.accessibilityIdentifier = "fixture-body"
        bodyField.accessibilityLabel = "Body"
        bodyField.font = .preferredFont(forTextStyle: .body)
        bodyField.layer.borderWidth = 1
        bodyField.layer.borderColor = UIColor.secondaryLabel.cgColor
        bodyField.layer.cornerRadius = 6
        bodyField.autocorrectionType = .no
        bodyField.autocapitalizationType = .none
        let dismiss = UIButton(type: .system)
        dismiss.setTitle("Dismiss keyboard", for: .normal)
        dismiss.accessibilityIdentifier = "fixture-dismiss-keyboard"
        dismiss.addTarget(self, action: #selector(dismissKeyboard), for: .touchUpInside)
        let save = UIButton(type: .system)
        save.setTitle("Save synthetic record", for: .normal)
        save.accessibilityIdentifier = "fixture-save"
        save.addTarget(self, action: #selector(saveRecord), for: .touchUpInside)
        let stack = UIStackView(arrangedSubviews: [heading, keyboardState, titleField, bodyField, dismiss, save])
        stack.axis = .vertical
        stack.spacing = 16
        stack.translatesAutoresizingMaskIntoConstraints = false
        let scroll = UIScrollView()
        scroll.keyboardDismissMode = .onDrag
        scroll.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(scroll)
        scroll.addSubview(stack)
        NSLayoutConstraint.activate([
            scroll.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            scroll.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            scroll.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor),
            stack.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor, constant: -24),
            stack.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 24),
            stack.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -24),
            stack.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor, constant: -48),
            titleField.heightAnchor.constraint(equalToConstant: 44),
            bodyField.heightAnchor.constraint(equalToConstant: 90),
            dismiss.heightAnchor.constraint(equalToConstant: 44),
            save.heightAnchor.constraint(equalToConstant: 44)
        ])
    }

    @objc private func dismissKeyboard() {
        view.endEditing(true)
    }

    @objc private func keyboardShown(_ notification: Notification) {
        keyboardState.text = "Keyboard shown"
    }

    @objc private func keyboardHidden(_ notification: Notification) {
        keyboardState.text = "Keyboard hidden"
    }

    @objc private func saveRecord() {
        // Keep the final counter dependent on both real input fields.
        guard titleField.text == "Synthetic title", bodyField.text == "Synthetic body" else { return }
        view.endEditing(true)
        let completion = onSave
        dismiss(animated: true) { completion?() }
    }
}
