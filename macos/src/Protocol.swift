import Foundation

struct Point2D: Codable {
    let x: Double
    let y: Double
}

struct DisplayInfo: Codable {
    let index: Int
    let width: Int
    let height: Int
    let originX: Int
    let originY: Int
    let isMain: Bool
}

struct OverlayShape: Decodable {
    let kind: String
    let x: Double?
    let y: Double?
    let width: Double?
    let height: Double?
    let radius: Double?
    let x1: Double?
    let y1: Double?
    let x2: Double?
    let y2: Double?
    let points: [Point2D]?
    let label: String?
    let color: String?
}

struct ActionParams: Codable {
    let x: Double?
    let y: Double?
    let endX: Double?
    let endY: Double?
    let path: [Point2D]?
    let text: String?
    let clearBeforeTyping: Bool?
    let pressEnter: Bool?
    let keys: String?
    let direction: String?
    let magnitude: Double?
    let durationMs: Int?
    let app: String?
    let url: String?
    let intent: String?
}

struct CoreMessage: Decodable {
    let type: String
    // status
    let state: String?
    let model: String?
    let step: Int?
    let monthlyUsd: Double?
    let warnUsd: Double?
    let limitUsd: Double?
    let message: String?
    // request ids
    let requestId: String?
    let taskId: String?
    let display: Int?
    let followFocusedWindow: Bool?
    // coords / overlay
    let x: Double?
    let y: Double?
    let width: Double?
    let height: Double?
    let maxElements: Int?
    let intent: String?
    let shapes: [OverlayShape]?
    // execute_action
    let action: String?
    let params: ActionParams?
    // request_approval
    let reason: String?
    let actionSummary: String?
    // task_finished
    let status: String?
    let summary: String?
    let steps: Int?
    let estimatedUsd: Double?
    // preview_ui
    let mode: String?
    let level: Double?
    let openSettings: Bool?
}

struct HelloPayload: Encodable {
    let type = "hello"
    let screenWidth: Int
    let screenHeight: Int
    let scaleFactor: Double
}

struct StartTaskPayload: Encodable {
    let type = "start_task"
    let taskId: String
    let prompt: String
}

struct ScreenshotResultPayload: Encodable {
    let type = "screenshot_result"
    let requestId: String
    let base64Jpeg: String
    let frameHash: String
    let activeApp: String
    let windowId: String
    let screenWidth: Int
    let screenHeight: Int
    let displayIndex: Int?
    let originX: Int?
    let originY: Int?
    let displays: [DisplayInfo]?
}

struct PreCaptureFramePayload: Encodable {
    let type = "pre_capture_frame"
    let base64Jpeg: String
    let frameHash: String
    let activeApp: String
    let windowId: String
    let screenWidth: Int
    let screenHeight: Int
    let displayIndex: Int?
    let originX: Int?
    let originY: Int?
    let displays: [DisplayInfo]?
}

struct AXInspectResultPayload: Encodable {
    let type = "ax_inspect_result"
    let requestId: String
    let role: String
    let title: String
    let label: String
    let windowId: String
    let available: Bool
}

struct AXTreeElementPayload: Encodable {
    let ref: String
    let role: String
    let title: String
    let value: String?
    let x: Double
    let y: Double
    let left: Double
    let top: Double
    let width: Double
    let height: Double
    let enabled: Bool?
}

struct AXTreeResultPayload: Encodable {
    let type = "ax_tree_result"
    let requestId: String
    let appName: String
    let windowTitle: String
    let windowId: String
    let elements: [AXTreeElementPayload]
    let truncated: Bool
    let available: Bool
}

struct ActionResultPayload: Encodable {
    let type = "action_result"
    let requestId: String
    let ok: Bool
    let error: String?
}

struct ApprovalResponsePayload: Encodable {
    let type = "approval_response"
    let requestId: String
    let approved: Bool
}

struct KillSwitchPayload: Encodable {
    let type = "kill_switch"
    let reason: String
}

struct UserInputActivityPayload: Encodable {
    let type = "user_input_activity"
    let kind: String
}

// MARK: - Phase 3.5: Live Voice (/live) & REST Sync Protocol

struct LiveServerMessage: Decodable {
    let type: String
    // live_status
    let state: String?
    let model: String?
    let liveFreeTier: Bool?
    let videoEnabled: Bool?
    let keepAwakeEnabled: Bool?
    let hybridDomEnabled: Bool?
    let shellConnected: Bool?
    let activeTaskRunning: Bool?
    let idleRemainingSec: Int?
    let sessionUsd: Double?
    let monthlyUsd: Double?
    let warnUsd: Double?
    let limitUsd: Double?
    let message: String?
    // live_audio_out
    let base64Pcm24k: String?
    let mimeType: String?
    // live_transcript
    let role: String?
    let text: String?
    let final: Bool?
    // live_tool_event
    let name: String?
    let status: String?
    let detail: String?
}

struct LiveStartPayload: Encodable {
    let type = "live_start"
    let videoEnabled: Bool
    let voiceName: String?
}

struct LiveStopPayload: Encodable {
    let type = "live_stop"
    let reason: String?
}

struct LiveAudioPayload: Encodable {
    let type = "live_audio"
    let base64Pcm16k: String
}

struct LiveAudioEndPayload: Encodable {
    let type = "live_audio_end"
}

struct LiveTextPayload: Encodable {
    let type = "live_text"
    let text: String
}

struct LiveVideoTogglePayload: Encodable {
    let type = "live_video_toggle"
    let enabled: Bool
}

struct LiveKeepAwakeTogglePayload: Encodable {
    let type = "live_keep_awake_toggle"
    let enabled: Bool
}

struct LiveHybridDomTogglePayload: Encodable {
    let type = "live_hybrid_dom_toggle"
    let enabled: Bool
}

struct LiveTaskStopPayload: Encodable {
    let type = "live_task_stop"
}

struct CoreHealthSnapshot: Decodable {
    let ok: Bool
    let connectedShell: Bool?
    let defaultModel: String?
    let actionProvider: String?
    let actionModel: String?
    let actionEffort: String?
    let liveFreeTier: Bool?
    let hasApiKey: Bool?
    let hasSeparateLiveKey: Bool?
    let keepAwakeEnabled: Bool?
    let hybridDomEnabled: Bool?
    let monthlyUsd: Double?
    let warnUsd: Double?
    let limitUsd: Double?
}

struct CoreSettingsUpdatePayload: Encodable {
    let keepAwakeEnabled: Bool?
    let hybridDomEnabled: Bool?
    let uiLanguage: String?
    let apiKey: String?
    let liveApiKey: String?
    let warnUsd: Double?
    let limitUsd: Double?
}
