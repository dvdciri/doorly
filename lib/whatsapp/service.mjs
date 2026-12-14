import { withSession } from "./session.mjs";
import { link } from "./link.mjs";

export async function run(action, input, signal, emit = () => {}) {
  const api = action === "forget" ? null : await import("baileys");
  return withSession(async (store, stop) => {
    let last;
    await link(
      action,
      store,
      (event) => {
        last = event;
        emit(event);
      },
      stop,
      api,
      input,
    );
    return last;
  }, signal);
}
