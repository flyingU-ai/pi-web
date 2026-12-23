import { configureHttpDispatcher } from "@/lib/http-dispatcher";
import { closeAllAgentEventStreams } from "@/lib/agent-event-stream";

export function registerNodeInstrumentation(): void {
  configureHttpDispatcher();
  if (process.env.NEXT_PUBLIC_SWARM_V41 !== '0' && process.env.PI_WEB_SWARM_S1 !== '0') {
    void import('@/lib/swarm-supervisor').then(m => m.resumeSupervision()).catch(() => {
      console.error('[swarm] supervisor unavailable');
    });
  }
  void import("@/lib/workspace-runner").then(m => m.resumeWorkspaceTasks()).catch(() => {
    console.error("[pi-web] task resume failed");
  });
  void import("@/lib/extra-runner").then((extra) => extra.resumeExtraLoops()).catch((error) => {
    console.error("[pi-web] extra resume failed:", error instanceof Error ? error.message : error);
  });
  void import("@/lib/plan-runner").then((plan) => plan.resumePlanLoops()).catch((error) => {
    console.error("[pi-web] plan resume failed:", error instanceof Error ? error.message : error);
  });

  // In production Next 16 answers SIGINT/SIGTERM with server.close() and waits
  // for every connection to end, without a timeout. SSE streams only end when
  // the client disconnects, so close them here or the process never exits.
  const shutdownStreams = () => closeAllAgentEventStreams();
  process.on("SIGINT", shutdownStreams);
  process.on("SIGTERM", shutdownStreams);
}
