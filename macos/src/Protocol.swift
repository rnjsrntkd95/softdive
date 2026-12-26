import Foundation

struct Point2D: Codable {
    let x: Double
    let y: Double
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
    // coords / overlay
    let x: Double?
    let y: Double?
    let width: Double?
    let height: Double?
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
