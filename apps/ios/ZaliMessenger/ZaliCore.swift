import Foundation
import CoreBridge

/// Swift wrapper around the Rust Core crate's C ABI (`zali_bus_dispatch`), linked
/// via `ZaliCore.xcframework` (see `build_ios_core.sh` / `project.yml`). Ported
/// verbatim from `macOS/Sources/ZaliMessenger/Services/ZaliCore.swift` — same FFI
/// surface, same JSON-in/JSON-out bus protocol, so this file should stay in sync
/// with the macOS version if the Core crate's API ever changes.
class ZaliCore {
    static let shared = ZaliCore()

    /// Participants are lowercased and sorted on the lowercased form, exactly like
    /// `canonicalConversationScope` in the web layer and `ZaliCore.swift` on macOS:
    /// the key map is filed under the lowercase scope, so a record's server casing
    /// (`Pivovarca`) would never find its key — see the Android twin of this fix.
    static func dmConversationScope(_ a: String, _ b: String) -> String? {
        let first = a.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let second = b.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !first.isEmpty, !second.isEmpty else { return nil }
        let sorted = [first, second].sorted()
        return "dm:\(sorted[0]):\(sorted[1])"
    }

    static func serverConversationScope(_ serverId: String, _ channelId: String) -> String? {
        let sid = serverId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cid = channelId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !sid.isEmpty, !cid.isEmpty else { return nil }
        return "server:\(sid):\(cid)"
    }

    private static func pushCandidateKey(_ keys: inout [String], _ key: String?) {
        guard let key else { return }
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !keys.contains(trimmed) else { return }
        keys.append(trimmed)
    }

    /// The conversation scope a message belongs to, or nil when it can't be derived.
    /// Mirrors the branch order in `candidateMessageKeys` — a server-scoped message is
    /// never treated as a DM. Ported from the macOS shell's ZaliCore.
    static func conversationScope(
        participantA: String?,
        participantB: String?,
        serverId: String? = nil,
        channelId: String? = nil
    ) -> String? {
        if let serverId, !serverId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            guard let channelId else { return nil }
            return serverConversationScope(serverId, channelId)
        }
        guard let participantA, let participantB else { return nil }
        return dmConversationScope(participantA, participantB)
    }

    /// Whether the conversation key for this message's own scope is already known.
    /// Distinguishes "the key hasn't reached this device yet" (transient, repairs itself
    /// once key sync converges) from "we had the key and it didn't work".
    static func hasConversationScopeKey(
        conversationKeys: [String: String],
        participantA: String?,
        participantB: String?,
        serverId: String? = nil,
        channelId: String? = nil
    ) -> Bool {
        guard let scope = conversationScope(
            participantA: participantA,
            participantB: participantB,
            serverId: serverId,
            channelId: channelId
        ) else { return false }
        let key = conversationKeys[scope]?.trimmingCharacters(in: .whitespacesAndNewlines)
        return !(key ?? "").isEmpty
    }

    static func candidateMessageKeys(
        currentKey: String,
        conversationKeys: [String: String] = [:],
        participantA: String?,
        participantB: String?,
        serverId: String? = nil,
        channelId: String? = nil
    ) -> [String] {
        var keys: [String] = []

        // This conversation's own key and its older (`alt:`) keys, BEFORE the generic tail
        // the callers append. That tail walks the whole map in sorted order under a cap, and
        // `alt:` entries sort ahead of `dm:`/`server:` ones — so on a device with a long key
        // history the first slots went to the `alt:` keys of conversations whose names come
        // earlier in the alphabet, and the key a message was written under was never tried.
        // Mirror of native/cache.rs::candidate_message_keys and ZaliCoreBridge.kt.
        func pushOwnScope(_ scope: String) {
            pushCandidateKey(&keys, conversationKeys[scope])
            let prefix = "alt:\(scope):"
            for name in conversationKeys.keys.filter({ $0.hasPrefix(prefix) }).sorted() {
                pushCandidateKey(&keys, conversationKeys[name])
            }
        }

        if let serverId, !serverId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            if let channelId, let scope = serverConversationScope(serverId, channelId) {
                pushOwnScope(scope)
            }
        } else if let participantA, let participantB, let scope = dmConversationScope(participantA, participantB) {
            pushOwnScope(scope)
        }

        pushCandidateKey(&keys, currentKey)

        return keys
    }

    struct AttachmentPayload: Codable {
        let name: String
        let archivePath: String
        let mimeType: String
        let kind: String
        let size: UInt64
    }

    struct MessagePayload: Codable {
        let sender: String
        let text: String
        let timestamp: UInt64
        let keyVersion: Int?
        let attachments: [AttachmentPayload]?
    }

    /// Sends a JSON-serialized command payload to the Rust ZaliBus and returns the result.
    func dispatch(addressCommand: String, args: [String: Any]) -> [String: Any]? {
        guard let argsData = try? JSONSerialization.data(withJSONObject: args, options: []),
              let argsStr = String(data: argsData, encoding: .utf8) else {
            return ["success": false, "error": "Failed to serialize arguments to JSON"]
        }

        guard let cResult = zali_bus_dispatch(addressCommand, argsStr) else {
            return nil
        }
        defer {
            zali_bus_free_string(cResult)
        }

        let resultStr = String(cString: cResult)
        guard let resultData = resultStr.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: resultData, options: []) as? [String: Any] else {
            return ["success": false, "error": "Failed to parse JSON result from bus"]
        }

        return dict
    }

    func packMessage(
        sender: String,
        text: String,
        output: String,
        key: String,
        keyVersion: Int = 2,
        attachments: [[String: Any]] = []
    ) -> Bool {
        guard !key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return false
        }
        var args: [String: Any] = [
            "sender": sender,
            "text": text,
            "key": key,
            "output_path": output
        ]
        if !attachments.isEmpty {
            args["attachments"] = attachments
        }
        args["key_version"] = max(1, keyVersion)
        if let result = dispatch(addressCommand: "zali_net:pack_message", args: args),
           let success = result["success"] as? Bool {
            return success
        }
        return false
    }

    func unpackMessage(archivePath: String, tempDir: String, key: String) -> MessagePayload? {
        guard !key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return nil
        }
        let args: [String: Any] = [
            "archive_path": archivePath,
            "temp_dir": tempDir,
            "key": key
        ]
        if let result = dispatch(addressCommand: "zali_net:unpack_message", args: args),
           let success = result["success"] as? Bool, success,
           let data = result["data"] {
            guard let json = try? JSONSerialization.data(withJSONObject: data, options: []),
                  let payload = try? JSONDecoder().decode(MessagePayload.self, from: json) else {
                return nil
            }
            return payload
        }
        return nil
    }

    func unpackMessage(archivePath: String, tempDir: String, keys: [String]) -> MessagePayload? {
        var tried = Set<String>()
        for key in keys {
            let normalized = key.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !normalized.isEmpty, tried.insert(normalized).inserted else { continue }
            if let payload = unpackMessage(archivePath: archivePath, tempDir: tempDir, key: normalized) {
                return payload
            }
        }
        return nil
    }
}
