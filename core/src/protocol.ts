export type KillReason = "esc_double_tap" | "mouse_moved" | "menu_stop";

export type AgentState =
  | "idle"
  | "running"
  | "waiting_approval"
  | "stopped"
  | "error";

export type ActionType =
  | "click"
  | "double_click"
  | "right_click"
  | "move"
  | "drag"
  | "draw_path"
  | "type"
  | "key_combo"
  | "scroll"
  | "open"
  | "wait";

export interface Point2D {
  x: number;
  y: number;
}

export interface DisplayInfo {
  index: number;
  width: number;
  height: number;
  originX: number;
  originY: number;
  isMain: boolean;
}

export interface OverlayShape {
  kind: "rect" | "circle" | "arrow" | "polyline";
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  radius?: number;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  points?: Point2D[];
  label?: string;
  color?: string;
}

export interface ActionParams {
  x?: number;
  y?: number;
  endX?: number;
  endY?: number;
  path?: Point2D[];
  text?: string;
  clearBeforeTyping?: boolean;
  pressEnter?: boolean;
  keys?: string;
  direction?: "up" | "down" | "left" | "right";
  magnitude?: number;
  durationMs?: number;
  app?: string;
  url?: string;
  intent?: string;
}

export interface AXElementInfo {
  role: string;
  title: string;
  label: string;
  windowId: string;
  available: boolean;
}

export interface AXTreeElement {
  ref: string;
  role: string;
  title: string;
  value?: string;
  /** Point to click; not always the center of the frame. */
  x: number;
  y: number;
  left: number;
  top: number;
  width: number;
  height: number;
  enabled?: boolean;
}

// Shell -> Core messages
export type ShellToCoreMessage =
  | {
      type: "hello";
      screenWidth: number;
      screenHeight: number;
      scaleFactor: number;
    }
  | {
      type: "start_task";
      taskId: string;
      prompt: string;
    }
  | {
      type: "screenshot_result";
      requestId: string;
      base64Jpeg: string;
      frameHash: string;
      activeApp: string;
      windowId: string;
      screenWidth: number;
      screenHeight: number;
      displayIndex?: number;
      originX?: number;
      originY?: number;
      displays?: DisplayInfo[];
    }
  | {
      type: "pre_capture_frame";
      base64Jpeg: string;
      frameHash: string;
      activeApp: string;
      windowId: string;
      screenWidth: number;
      screenHeight: number;
      displayIndex?: number;
      originX?: number;
      originY?: number;
      displays?: DisplayInfo[];
    }
  | {
      type: "ax_inspect_result";
      requestId: string;
      role: string;
      title: string;
      label: string;
      windowId: string;
      available: boolean;
    }
  | {
      type: "ax_tree_result";
      requestId: string;
      appName: string;
      windowTitle: string;
      windowId: string;
      elements: AXTreeElement[];
      truncated: boolean;
      available: boolean;
    }
  | {
      type: "action_result";
      requestId: string;
      ok: boolean;
      error?: string;
    }
  | {
      type: "approval_response";
      requestId: string;
      approved: boolean;
    }
  | {
      type: "kill_switch";
      reason: KillReason;
    }
  | {
      type: "user_input_activity";
      kind: "mouse" | "keyboard";
    };

// Core -> Shell messages
export type CoreToShellMessage =
  | {
      type: "status";
      state: AgentState;
      model: string;
      step: number;
      monthlyUsd: number;
      warnUsd: number;
      limitUsd: number;
      message: string;
    }
  | {
      type: "capture_screenshot";
      requestId: string;
      display?: number;
      followFocusedWindow?: boolean;
    }
  | {
      type: "ax_inspect";
      requestId: string;
      x: number;
      y: number;
    }
  | {
      type: "ax_tree";
      requestId: string;
      maxElements?: number;
    }
  | {
      type: "overlay_show";
      x: number;
      y: number;
      width: number;
      height: number;
      intent: string;
      model: string;
      step: number;
    }
  | {
      type: "overlay_draw";
      shapes: OverlayShape[];
    }
  | {
      type: "overlay_clear";
    }
  | {
      type: "execute_action";
      requestId: string;
      action: ActionType;
      params: ActionParams;
    }
  | {
      type: "request_approval";
      requestId: string;
      intent: string;
      reason: string;
      actionSummary: string;
    }
  | {
      type: "task_finished";
      taskId: string;
      status: "completed" | "stopped" | "blocked_budget" | "error";
      summary: string;
      steps: number;
      estimatedUsd: number;
    }
  | {
      type: "preview_ui";
      mode?: "idle" | "voice_active" | "acting" | "approval";
      level?: number;
      openSettings?: boolean;
    };

// Phase 3: Live Voice & 1 FPS Screen Protocol (/live)
export type LiveSessionState =
  | "disconnected"
  | "connecting"
  | "active"
  | "paused_idle"
  | "blocked_budget"
  | "error";

export type LiveClientToCoreMessage =
  | {
      type: "live_start";
      videoEnabled?: boolean;
      voiceName?: string;
    }
  | {
      type: "live_stop";
      reason?: string;
    }
  | {
      type: "live_audio";
      base64Pcm16k: string;
    }
  | {
      type: "live_audio_end";
    }
  | {
      type: "live_text";
      text: string;
    }
  | {
      type: "live_video_toggle";
      enabled: boolean;
    }
  | {
      type: "live_keep_awake_toggle";
      enabled: boolean;
    }
  | {
      type: "live_hybrid_dom_toggle";
      enabled: boolean;
    }
  | {
      type: "live_task_stop";
    };

export type LiveCoreToClientMessage =
  | {
      type: "live_status";
      state: LiveSessionState;
      model: string;
      liveFreeTier: boolean;
      videoEnabled: boolean;
      keepAwakeEnabled: boolean;
      hybridDomEnabled: boolean;
      shellConnected: boolean;
      activeTaskRunning: boolean;
      idleRemainingSec: number;
      sessionUsd: number;
      monthlyUsd: number;
      warnUsd: number;
      limitUsd: number;
      message: string;
    }
  | {
      type: "live_audio_out";
      base64Pcm24k: string;
      mimeType: string;
    }
  | {
      type: "live_interrupted";
    }
  | {
      type: "live_transcript";
      role: "user" | "assistant" | "system";
      text: string;
      final: boolean;
    }
  | {
      type: "live_tool_event";
      name: string;
      status: "started" | "completed" | "error";
      detail: string;
    };
