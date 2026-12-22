import Foundation
import AppKit
import UserNotifications

@MainActor
final class NativeNotificationService {
    static let shared = NativeNotificationService()

    private struct PendingNotification {
        let sender: String
        let text: String
        let attachmentCount: Int
        let serverId: String?
        let channelId: String?
        let silent: Bool
        let conversation: String?
        let unreadCount: Int
        let title: String?
    }

    private var authorizationKnown = false
    private var authorizationGranted = false
    private var pendingNotifications: [PendingNotification] = []
    private var isRequestingAuthorization = false

    private init() {}

    func requestAuthorization() {
        guard !isRequestingAuthorization else { return }
        isRequestingAuthorization = true
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, error in
            DispatchQueue.main.async {
                self.isRequestingAuthorization = false
                self.authorizationKnown = true
                self.authorizationGranted = granted
                if let error {
                    print("[ZALI][NOTIFY] authorization error=\(error.localizedDescription)")
                    return
                }
                print("[ZALI][NOTIFY] authorization granted=\(granted)")
                if granted {
                    self.flushPendingNotifications()
                }
            }
        }
    }

    /// `silent` — режим «в игре» получателя: уведомление показывается, но без звука
    /// и не пробивает фокус (web/src/interface/game_focus.js).
    /// `conversation` — ключ переписки (`dm:<собеседник>` / `<сервер>:<канал>`), `unreadCount` —
    /// сколько непрочитанного в ней накопилось. Одно уведомление на переписку: каждое новое
    /// сообщение заменяет предыдущее, а не стоит отдельной строкой в центре уведомлений.
    /// `title` — готовый заголовок от веба: у групп и каналов это их название (spaces.js).
    func showMessageNotification(sender: String, text: String, attachmentCount: Int, serverId: String?, channelId: String?, silent: Bool = false, conversation: String? = nil, unreadCount: Int = 1, title: String? = nil) {
        refreshAuthorizationStatusIfNeeded()
        if !authorizationKnown {
            pendingNotifications.append(PendingNotification(
                sender: sender,
                text: text,
                attachmentCount: attachmentCount,
                serverId: serverId,
                channelId: channelId,
                silent: silent,
                conversation: conversation,
                unreadCount: unreadCount,
                title: title
            ))
            requestAuthorization()
            return
        }
        guard authorizationGranted else {
            print("[ZALI][NOTIFY] notification skipped because authorization is denied")
            NSApp.requestUserAttention(.criticalRequest)
            return
        }
        deliverMessageNotification(
            sender: sender,
            text: text,
            attachmentCount: attachmentCount,
            serverId: serverId,
            channelId: channelId,
            silent: silent,
            conversation: conversation,
            unreadCount: unreadCount,
            title: title
        )
    }

    private func flushPendingNotifications() {
        guard authorizationGranted, !pendingNotifications.isEmpty else { return }
        let queue = pendingNotifications
        pendingNotifications.removeAll()
        for notification in queue {
            deliverMessageNotification(
                sender: notification.sender,
                text: notification.text,
                attachmentCount: notification.attachmentCount,
                serverId: notification.serverId,
                channelId: notification.channelId,
                silent: notification.silent,
                conversation: notification.conversation,
                unreadCount: notification.unreadCount,
                title: notification.title
            )
        }
    }

    private func deliverMessageNotification(sender: String, text: String, attachmentCount: Int, serverId: String?, channelId: String?, silent: Bool, conversation: String?, unreadCount: Int, title: String?) {
        let cleanSender = sender.trimmingCharacters(in: .whitespacesAndNewlines)
        let titleSender = cleanSender.isEmpty ? "Zali Messenger" : cleanSender
        let trimmedText = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let body: String

        if !trimmedText.isEmpty {
            body = String(trimmedText.prefix(180))
        } else if attachmentCount > 0 {
            body = attachmentCount == 1 ? "Вложение" : "Вложения: \(attachmentCount)"
        } else {
            body = "Новое сообщение"
        }

        // Ключ переписки: тот же, что у web (`dm:<собеседник>` / `<сервер>:<канал>`). Без него
        // (старый клиент) — тот же ключ, собранный из полей сообщения.
        let key: String
        if let conversation, !conversation.isEmpty {
            key = conversation
        } else if let serverId, let channelId, !serverId.isEmpty, !channelId.isEmpty {
            key = "\(serverId):\(channelId)"
        } else {
            key = "dm:\(titleSender)"
        }

        let content = UNMutableNotificationContent()
        if let title = title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            content.title = title
        } else {
            content.title = serverId == nil && channelId == nil ? titleSender : "\(titleSender) в канале"
        }
        content.body = body
        if unreadCount > 1 {
            content.subtitle = "Новых сообщений: \(unreadCount)"
        }
        content.sound = silent ? nil : .default
        // Стопка в центре уведомлений — по переписке, а не одна на всех «dm».
        content.threadIdentifier = key
        content.categoryIdentifier = "zali-message"
        if #available(macOS 12.0, *) {
            // Тихое уведомление не должно пробивать «Не беспокоить» и игру на весь экран.
            content.interruptionLevel = silent ? .passive : .timeSensitive
            content.relevanceScore = silent ? 0.2 : 1.0
        }

        // Тот же идентификатор у переписки: UNUserNotificationCenter заменяет уже показанное
        // уведомление, а не добавляет строку. Звук у новой записи всё равно играет.
        let request = UNNotificationRequest(
            identifier: "zali-conversation-\(key)",
            content: content,
            trigger: nil
        )

        UNUserNotificationCenter.current().add(request) { error in
            if let error {
                print("[ZALI][NOTIFY] delivery error=\(error.localizedDescription)")
                NSApp.requestUserAttention(.criticalRequest)
            }
        }
    }

    private func refreshAuthorizationStatusIfNeeded() {
        guard !authorizationKnown else { return }
        recheckAuthorizationStatus()
    }

    func recheckAuthorizationStatus() {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            DispatchQueue.main.async {
                let granted = [.authorized, .provisional].contains(settings.authorizationStatus)
                    || settings.authorizationStatus.rawValue == 4
                let wasGranted = self.authorizationGranted
                self.authorizationKnown = settings.authorizationStatus != .notDetermined
                self.authorizationGranted = granted

                if granted && !wasGranted {
                    self.flushPendingNotifications()
                }
            }
        }
    }
}
