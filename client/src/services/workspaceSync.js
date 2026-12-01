// Manually synchronizes the local interview workspace with Supabase and exposes progress for the UI.
import { supabase } from "./supabase";
import { localStorageService } from "./localStorage";

let activeUserId = null;
let syncing = false;
const listeners = new Set();
let status = { state: "idle", progress: 0, lastSyncAt: null, totalBytes: 0, message: "Not synced on this device yet." };

const metadataKey = (userId) => `interview-workspace-sync:${userId}`;
const questionId = (question) => question._id || question.id;
const updatedAt = (question) => new Date(question.updatedAt || question.createdAt || 0).getTime();
const byteSize = (value) => new Blob([JSON.stringify(value)]).size;
const questionCount = (workspace) => Object.values(workspace.questions || {}).reduce((total, questions) => total + (Array.isArray(questions) ? questions.length : 0), 0);
const animateProgress = (target, message, duration = 2_500) => new Promise((resolve) => {
  const start = status.progress;
  const startedAt = Date.now();
  const tick = () => {
    const elapsed = Date.now() - startedAt;
    const completion = Math.min(elapsed / duration, 1);
    emit({ progress: Math.round(start + ((target - start) * completion)), message });
    if (completion < 1) window.setTimeout(tick, 50);
    else resolve();
  };
  tick();
});

function emit(next) {
  status = { ...status, ...next };
  listeners.forEach((listener) => listener(status));
}

function saveMetadata(cloudUpdatedAt = null) {
  if (!activeUserId) return;
  const previous = loadMetadata(activeUserId);
  localStorage.setItem(metadataKey(activeUserId), JSON.stringify({
    lastSyncAt: status.lastSyncAt,
    totalBytes: status.totalBytes,
    cloudUpdatedAt: cloudUpdatedAt || previous.cloudUpdatedAt || null
  }));
}

function loadMetadata(userId) {
  try { return JSON.parse(localStorage.getItem(metadataKey(userId)) || "null") || {}; } catch { return {}; }
}

function mergeQuestions(localQuestions = {}, cloudQuestions = {}) {
  const languages = new Set([...Object.keys(cloudQuestions), ...Object.keys(localQuestions)]);
  const merged = {};
  for (const language of languages) {
    const byId = new Map();
    for (const question of [...(cloudQuestions[language] || []), ...(localQuestions[language] || [])]) {
      const id = questionId(question);
      const existing = byId.get(id);
      if (!existing || updatedAt(question) >= updatedAt(existing)) byId.set(id, question);
    }
    merged[language] = [...byId.values()];
  }
  return merged;
}

function mergeWorkspace(local, cloud) {
  const questions = mergeQuestions(local.questions, cloud.questions);
  const languages = [...new Set([...(cloud.languages || []), ...(local.languages || []), ...Object.keys(questions)])];
  return { languages, questions };
}

async function fetchCloudWorkspace() {
  if (!supabase || !activeUserId) return null;
  const { data, error } = await supabase.from("user_workspaces").select("languages, questions, updated_at").eq("user_id", activeUserId).maybeSingle();
  if (error) throw error;
  return data;
}

function ensureReady() {
  if (!supabase) throw new Error("Supabase is not configured.");
  if (!activeUserId) throw new Error("No signed-in user is available for syncing.");
  if (!navigator.onLine) throw new Error("You are offline. Connect to the internet and try again.");
  if (syncing) throw new Error("A sync is already in progress.");
}

export const workspaceSync = {
  getStatus: () => status,
  subscribe(listener) {
    listeners.add(listener);
    listener(status);
    return () => listeners.delete(listener);
  },

  async start(userId) {
    activeUserId = userId;
    // Changes are intentionally stored locally until the user chooses Sync now.
    localStorageService.setSyncHandler(null);
    const saved = loadMetadata(userId);
    emit({ state: "idle", progress: 0, lastSyncAt: saved.lastSyncAt || null, totalBytes: saved.totalBytes || 0, message: saved.lastSyncAt ? "Ready to sync." : "Not synced on this device yet." });

    if (!supabase || !navigator.onLine) return { needsRestore: false };
    try {
      const cloud = await fetchCloudWorkspace();
      const local = localStorageService.getWorkspaceSnapshot();
      const cloudHasData = cloud && (cloud.languages?.length || questionCount(cloud));
      const localHasData = local.languages.length || questionCount(local);
      const cloudWasAlreadyHandled = Boolean(
        saved.cloudUpdatedAt
        && cloud?.updated_at
        && new Date(saved.cloudUpdatedAt).getTime() >= new Date(cloud.updated_at).getTime()
      );
      return { needsRestore: Boolean(cloudHasData && !localHasData && !cloudWasAlreadyHandled), cloudUpdatedAt: cloud?.updated_at || null, cloudBytes: cloud ? byteSize({ languages: cloud.languages, questions: cloud.questions }) : 0 };
    } catch (error) {
      console.warn("Workspace availability check failed:", error.message);
      return { needsRestore: false };
    }
  },

  async syncNow() {
    ensureReady();
    syncing = true;
    try {
      emit({ state: "syncing", progress: 1, message: "Preparing your workspace..." });
      const local = localStorageService.getWorkspaceSnapshot();
      const cloudRequest = fetchCloudWorkspace();
      await animateProgress(25, "Checking cloud changes...");
      const cloud = await cloudRequest;
      const workspace = mergeWorkspace(local, cloud || { languages: [], questions: {} });
      localStorageService.replaceWorkspaceSnapshot(workspace);
      const totalBytes = byteSize(workspace);
      await animateProgress(60, "Preparing data for upload...");
      const cloudUpdatedAt = new Date().toISOString();
      const saveRequest = supabase.from("user_workspaces").upsert({ user_id: activeUserId, languages: workspace.languages, questions: workspace.questions, updated_at: cloudUpdatedAt }, { onConflict: "user_id" });
      await animateProgress(85, "Saving workspace securely...");
      const { error } = await saveRequest;
      if (error) throw error;
      await animateProgress(100, "Finalizing workspace sync...");
      const lastSyncAt = new Date().toISOString();
      emit({ state: "complete", progress: 100, lastSyncAt, totalBytes, message: "Workspace synced successfully." });
      saveMetadata(cloudUpdatedAt);
      return status;
    } catch (error) {
      emit({ state: "error", progress: 0, message: error.message || "Workspace sync failed." });
      throw error;
    } finally {
      syncing = false;
    }
  },

  async restoreFromCloud() {
    ensureReady();
    syncing = true;
    try {
      emit({ state: "syncing", progress: 1, message: "Preparing saved data download..." });
      const cloudRequest = fetchCloudWorkspace();
      await animateProgress(30, "Downloading your saved workspace...");
      const cloud = await cloudRequest;
      if (!cloud) throw new Error("No saved workspace was found for this account.");
      await animateProgress(65, "Combining saved workspace data...");
      const workspace = mergeWorkspace(localStorageService.getWorkspaceSnapshot(), cloud);
      localStorageService.replaceWorkspaceSnapshot(workspace);
      await animateProgress(90, "Saving workspace on this device...");
      const totalBytes = byteSize(workspace);
      await animateProgress(100, "Finalizing saved workspace...");
      const lastSyncAt = new Date().toISOString();
      emit({ state: "complete", progress: 100, lastSyncAt, totalBytes, message: "Saved workspace loaded on this device." });
      saveMetadata(cloud.updated_at);
      return status;
    } catch (error) {
      emit({ state: "error", progress: 0, message: error.message || "Could not load the saved workspace." });
      throw error;
    } finally {
      syncing = false;
    }
  },

  stop() {
    localStorageService.setSyncHandler(null);
    activeUserId = null;
    syncing = false;
    emit({ state: "idle", progress: 0, lastSyncAt: null, totalBytes: 0, message: "Not signed in." });
  }
};
