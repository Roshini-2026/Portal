// =========================================================================
// SUPABASE CONNECTION, DATE/TIME HELPERS
// =========================================================================

// The publishable key is meant to be public: the tables are locked and can
// only be reached through the app_* database functions (see supabase_setup.sql).
const SUPABASE_URL = 'https://hhrodzklspoewycgrmnd.supabase.co';
const SUPABASE_KEY = 'sb_publishable_21Jg6yWUrhTq52DtWYidJg_1D4QQ84g';

const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

// Call a database function; throws an Error with a readable message on failure
const rpc = async (fn, args) => {
  const { data, error } = await sb.rpc(fn, args);
  if (error) throw new Error(error.message || 'Request failed.');
  return data;
};

// Tell other open portals to re-read (carries no data)
const announceChange = () => {
  fetch(`${SUPABASE_URL}/realtime/v1/api/broadcast`, {
    method: 'POST',
    keepalive: true,
    headers: { apikey: SUPABASE_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messages: [{ topic: 'portal-sync', event: 'changed', payload: {}, private: false }],
    }),
  }).catch(() => {});
};

const SESSION_KEY = 'nexusteam_active_session_v2';
const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB limit for all file formats

// Format full date and time for activity/announcements
const formatDateTime = (isoString) => {
  if (!isoString) return '—';
  const date = new Date(isoString);
  return date.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  });
};

// Format date only (e.g., 07 Dec 2026)
const formatDateOnly = (isoString) => {
  if (!isoString) return '—';
  const date = new Date(isoString);
  return date.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
};

// Format time only (e.g., 04:43 PM)
const formatTimeOnly = (isoString) => {
  if (!isoString) return '—';
  const date = new Date(isoString);
  return date.toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
};

// Calculate login-to-logout duration (or active elapsed time if still logged in)
const calculateDuration = (loginIso, logoutIso) => {
  if (!loginIso) return '—';
  const start = new Date(loginIso).getTime();
  const end = logoutIso ? new Date(logoutIso).getTime() : Date.now();
  const diffMs = Math.max(0, end - start);
  const totalSecs = Math.floor(diffMs / 1000);
  const hrs = Math.floor(totalSecs / 3600);
  const mins = Math.floor((totalSecs % 3600) / 60);
  const secs = totalSecs % 60;
  if (hrs > 0) return `${hrs}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
};

// Format human-readable attachment size
const formatBytes = (bytes) => {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
};
