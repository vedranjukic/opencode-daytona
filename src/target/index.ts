/**
 * TargetManager — owns one LocalForwarder per workspace. The adaptor's
 * `target(info)` hook always returns the same loopback URL for a given
 * workspace ID, regardless of how many signed preview URLs we rotate
 * through upstream.
 */

import { LocalForwarder } from "./local-forwarder.js";
import { SignedUrlCache } from "./signed-url-cache.js";

export { LocalForwarder } from "./local-forwarder.js";
export { SignedUrlCache } from "./signed-url-cache.js";

interface Entry {
  forwarder: LocalForwarder;
  cache: SignedUrlCache;
}

export class TargetManager {
  private readonly workspaces = new Map<string, Entry>();

  async forWorkspace(
    workspaceId: string,
    cacheFactory: () => SignedUrlCache,
  ): Promise<string> {
    const existing = this.workspaces.get(workspaceId);
    if (existing) return existing.forwarder.url;

    const cache = cacheFactory();
    const forwarder = await LocalForwarder.start({ urlCache: cache });
    this.workspaces.set(workspaceId, { forwarder, cache });
    return forwarder.url;
  }

  async stop(workspaceId: string): Promise<void> {
    const entry = this.workspaces.get(workspaceId);
    if (!entry) return;
    this.workspaces.delete(workspaceId);
    entry.cache.stop();
    await entry.forwarder.stop();
  }

  async shutdown(): Promise<void> {
    const ids = [...this.workspaces.keys()];
    await Promise.all(ids.map((id) => this.stop(id)));
  }
}
