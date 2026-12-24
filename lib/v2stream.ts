import type { Id } from "./v2followup";

export type CrossEvent =
  | { type: "delta"; id: Id; text: string }
  | { type: "complete" | "failed"; id: Id; ms: number };

export type Emit = (event: CrossEvent) => void;

// Keep settlement running if a reader disconnects. Only public answer text is emitted.
export function streamCross(tokens: number, settle: (emit: Emit) => Promise<unknown>) {
  let connected = true;
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: unknown) => {
        if (connected) controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
      };
      send({ type: "start", tokens });
      const heartbeat = setInterval(() => send({type: "ping"}), 12_000);
      try {
        const data = await settle(send);
        send({type: "done", data});
      } catch {
        send({type: "done", data: { error: "Could not confirm the result. Check your balance before retrying." }});
      } finally {
        clearInterval(heartbeat);
        if (connected) controller.close();
        connected = false;
      }
    },
    cancel() { connected = false; },
  });
  return new Response(stream, { headers: {
    "content-type": "application/x-ndjson; charset=utf-8",
    "cache-control": "no-store, no-transform",
    "x-accel-buffering": "no",
  }});
}
