// =========================================================================
// NEXUSTEAM PORTAL — MAIN APPLICATION & ROLE-BASED MODULES
// =========================================================================
const { useState, useEffect, useRef, useMemo } = React;

// Safe Lucide icon wrapper
const Icon = ({ name, className = 'w-4 h-4', strokeWidth = 2 }) => {
  const ref = useRef(null);
  useEffect(() => {
    if (ref.current && window.lucide) {
      ref.current.innerHTML = '';
      const el = document.createElement('i');
      el.setAttribute('data-lucide', name);
      el.className = className;
      el.setAttribute('stroke-width', strokeWidth);
      ref.current.appendChild(el);
      window.lucide.createIcons({ root: ref.current });
    }
  }, [name, className, strokeWidth]);
  return <span ref={ref} className="inline-flex items-center justify-center shrink-0" />;
};

// Normalize usernames consistently across creation and sign-in
const normalizeUsername = (value) =>
  String(value || '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase()
    .replace(/\s+/g, '.');

// Check if a message is unread for a given user
const isMessageUnreadForUser = (msg, userId, groups) => {
  if (!msg || !userId || msg.senderId === userId) return false;
  if (Array.isArray(msg.readBy) && msg.readBy.includes(userId)) return false;
  if (msg.chatType === 'private') return msg.targetId === userId;
  if (msg.chatType === 'group') {
    const grp = groups.find((g) => g.id === msg.targetId);
    return Boolean(grp && Array.isArray(grp.memberIds) && grp.memberIds.includes(userId));
  }
  return false;
};

const EMPTY_DATA = {
  users: [],
  groups: [],
  messages: [],
  announcements: [],
  activityLogs: [],
  settings: { portalName: 'Portal', departmentTagline: '' },
};

function App() {
  const [data, setData] = useState(EMPTY_DATA);
  const [ready, setReady] = useState(false);
  const [outbox, setOutbox] = useState([]); // messages still being sent
  const [readLocal, setReadLocal] = useState(() => new Set()); // read, not yet confirmed

  const [session, setSession] = useState(() => {
    try {
      const saved = sessionStorage.getItem(SESSION_KEY);
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  });
  const sessionRef = useRef(session);
  sessionRef.current = session;

  const [toast, setToast] = useState(null);
  const showToast = (message, type = 'info') => {
    setToast({ id: Date.now(), message, type });
  };

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(timer);
  }, [toast]);

  const endSession = (message) => {
    if (!sessionRef.current) return;
    sessionRef.current = null;
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch {}
    setSession(null);
    setData((prev) => ({ ...EMPTY_DATA, settings: prev.settings }));
    setOutbox([]);
    setReadLocal(new Set());
    setReady(false);
    if (message) showToast(message, 'error');
  };

  const handleError = (err) => {
    if (String(err.message).includes('SESSION_ENDED')) {
      endSession('Your session ended. Please sign in again, or contact your Administrator.');
    } else {
      showToast(err.message, 'error');
    }
  };

  // Load everything this user may see. Calls made while one is running are merged.
  const loadingRef = useRef(null);
  const againRef = useRef(false);
  const refresh = () => {
    if (loadingRef.current) {
      againRef.current = true;
      return loadingRef.current;
    }
    const run = async () => {
      do {
        againRef.current = false;
        const token = sessionRef.current?.token;
        if (!token) return;
        try {
          const next = await rpc('app_get_state', { p_token: token });
          if (sessionRef.current?.token !== token) continue;
          setData(next);
          setReady(true);
        } catch (err) {
          if (String(err.message).includes('SESSION_ENDED')) handleError(err);
          else console.warn('Refresh failed, will retry:', err.message);
        }
      } while (againRef.current);
    };
    loadingRef.current = run().finally(() => {
      loadingRef.current = null;
    });
    return loadingRef.current;
  };

  // Portal name for the sign-in screen
  useEffect(() => {
    if (session) return;
    rpc('app_public_settings')
      .then((settings) => settings && setData((prev) => ({ ...prev, settings })))
      .catch((err) => showToast(`Cannot reach the database: ${err.message}`, 'error'));
  }, [session]);

  // Real-time synchronization: the database announces changes, we re-read
  useEffect(() => {
    if (!session) return;
    const token = session.token;
    let connected = false;
    let debounce = null;
    let lastLoad = 0;
    const load = () => {
      lastLoad = Date.now();
      refresh();
    };
    load();

    const channel = sb
      .channel('portal-sync', { config: { private: false } })
      .on('broadcast', { event: 'changed' }, () => {
        clearTimeout(debounce);
        debounce = setTimeout(load, 200);
      })
      .subscribe((status) => {
        connected = status === 'SUBSCRIBED';
        if (connected) load();
      });

    // Backup in case the live connection is blocked or drops
    const poll = setInterval(() => {
      if (Date.now() - lastLoad >= (connected ? 10000 : 4000)) load();
    }, 2000);

    const beat = setInterval(() => {
      rpc('app_heartbeat', { p_token: token }).catch(handleError);
    }, 25000);

    const onWake = () => {
      if (document.visibilityState === 'visible') load();
    };
    const onLeave = () => {
      fetch(`${SUPABASE_URL}/rest/v1/rpc/app_go_away`, {
        method: 'POST',
        keepalive: true,
        headers: { apikey: SUPABASE_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_token: token }),
      })
        .then(announceChange)
        .catch(() => {});
    };

    window.addEventListener('focus', onWake);
    window.addEventListener('online', onWake);
    document.addEventListener('visibilitychange', onWake);
    window.addEventListener('pagehide', onLeave);
    return () => {
      clearTimeout(debounce);
      clearInterval(poll);
      clearInterval(beat);
      sb.removeChannel(channel);
      window.removeEventListener('focus', onWake);
      window.removeEventListener('online', onWake);
      document.removeEventListener('visibilitychange', onWake);
      window.removeEventListener('pagehide', onLeave);
    };
  }, [session]);

  // Run a database change, then re-read. Returns true when it succeeded.
  const mutate = async (fn, args, successMessage, successType = 'success') => {
    const token = sessionRef.current?.token;
    if (!token) return false;
    try {
      await rpc(fn, { p_token: token, ...args });
      announceChange();
      await refresh();
      if (successMessage) showToast(successMessage, successType);
      return true;
    } catch (err) {
      handleError(err);
      return false;
    }
  };

  const sendMessage = async (msg) => {
    setOutbox((prev) => [...prev, msg]);
    const ok = await mutate('app_send_message', {
      p_id: msg.id,
      p_chat_type: msg.chatType,
      p_target_id: msg.targetId,
      p_text: msg.text,
      p_attachment: msg.attachment,
    });
    setOutbox((prev) => prev.filter((m) => m.id !== msg.id));
    return ok;
  };

  const markRead = (ids) => {
    setReadLocal((prev) => new Set([...prev, ...ids]));
    rpc('app_mark_read', { p_token: sessionRef.current?.token, p_ids: ids }).catch((err) =>
      console.warn('Could not mark as read:', err.message)
    );
  };

  const downloadAttachment = async (messageId, attachment) => {
    try {
      const url =
        attachment.dataUrl ||
        (await rpc('app_get_attachment', {
          p_token: sessionRef.current?.token,
          p_message_id: messageId,
        }));
      const link = document.createElement('a');
      link.href = url;
      link.download = attachment.name;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } catch (err) {
      handleError(err);
    }
  };

  const currentUser = useMemo(() => {
    if (!session) return null;
    return data.users.find((u) => u.id === session.userId) || null;
  }, [session, data.users]);

  const messages = useMemo(() => {
    const userId = session?.userId;
    const saved = data.messages.map((m) =>
      readLocal.has(m.id) && !m.readBy.includes(userId) ? { ...m, readBy: [...m.readBy, userId] } : m
    );
    const savedIds = new Set(saved.map((m) => m.id));
    return [...saved, ...outbox.filter((m) => !savedIds.has(m.id))];
  }, [data.messages, outbox, readLocal, session]);

  const handleLogin = async (usernameInput, passwordInput) => {
    try {
      const res = await rpc('app_login', {
        p_username: usernameInput,
        p_password: passwordInput,
      });
      if (!res.ok) return res;
      const sessionObj = { userId: res.userId, token: res.token };
      try {
        sessionStorage.setItem(SESSION_KEY, JSON.stringify(sessionObj));
      } catch {}
      sessionRef.current = sessionObj;
      setSession(sessionObj);
      announceChange();
      showToast(`Welcome, ${res.fullName}.`, 'success');
      return { ok: true };
    } catch (err) {
      return { ok: false, error: `Cannot reach the database: ${err.message}` };
    }
  };

  const handleLogout = async () => {
    const token = sessionRef.current?.token;
    endSession();
    try {
      await rpc('app_logout', { p_token: token });
      announceChange();
      showToast('Logged out successfully.', 'info');
    } catch (err) {
      showToast(`Signed out here, but the server did not respond: ${err.message}`, 'error');
    }
  };

  return (
    <div className="min-h-screen flex flex-col">
      {toast && (
        <div className="fixed bottom-5 right-5 z-50 max-w-sm w-full">
          <div
            className={`flex items-center gap-3 px-4 py-3 rounded-xl shadow-lg border text-sm font-medium ${
              toast.type === 'error'
                ? 'bg-red-50 border-red-200 text-red-800'
                : toast.type === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-slate-900 border-slate-800 text-white'
            }`}
          >
            <Icon
              name={
                toast.type === 'error'
                  ? 'alert-circle'
                  : toast.type === 'success'
                  ? 'check-circle-2'
                  : 'info'
              }
              className="w-5 h-5 shrink-0"
            />
            <span className="flex-1">{toast.message}</span>
            <button
              type="button"
              onClick={() => setToast(null)}
              className="opacity-70 hover:opacity-100"
            >
              <Icon name="x" className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {!session ? (
        <LoginScreen portalSettings={data.settings} onLogin={handleLogin} />
      ) : !ready || !currentUser ? (
        <div className="min-h-screen flex items-center justify-center p-6 bg-slate-50 text-slate-700 text-sm">
          <div className="max-w-md w-full bg-white border border-slate-200 rounded-2xl p-6 shadow-sm font-bold text-slate-900">
            Loading NexusTeam Portal...
          </div>
        </div>
      ) : (
        <WorkspaceShell
          currentUser={currentUser}
          users={data.users}
          groups={data.groups}
          messages={messages}
          announcements={data.announcements}
          activityLogs={data.activityLogs}
          portalSettings={data.settings}
          mutate={mutate}
          sendMessage={sendMessage}
          markRead={markRead}
          downloadAttachment={downloadAttachment}
          onLogout={handleLogout}
          showToast={showToast}
        />
      )}
    </div>
  );
}

// Sign-In Screen (username + password only, no quick test accounts)
function LoginScreen({ portalSettings, onLogin }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const busyRef = useRef(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (busyRef.current) return;
    setErrorMsg('');
    if (!username.trim() || !password.trim()) {
      setErrorMsg('Please enter both username and password.');
      return;
    }
    busyRef.current = true;
    const res = await onLogin(username, password);
    busyRef.current = false;
    if (!res.ok) setErrorMsg(res.error);
  };

  return (
    <div className="min-h-screen flex flex-col lg:flex-row bg-slate-50">
      <div className="lg:w-5/12 bg-slate-900 text-white p-8 lg:p-12 flex flex-col justify-between">
        <div>
          <div className="flex items-center gap-3 mb-8">
            <div className="w-10 h-10 rounded-xl bg-indigo-600 flex items-center justify-center">
              <Icon name="shield-check" className="w-6 h-6 text-white" />
            </div>
            <div>
              <span className="font-bold text-lg tracking-tight block">
                {portalSettings.portalName}
              </span>
              <span className="text-xs text-slate-400">Internal Team Workspace</span>
            </div>
          </div>

          <h1 className="text-2xl sm:text-3xl font-bold leading-tight mb-4">
            Admin & Team Communication Portal.
          </h1>
          <p className="text-slate-300 text-sm leading-relaxed mb-8">
            Direct messaging, custom team groups, file sharing up to 10 MB across all file formats,
            and official announcements.
          </p>

          <div className="space-y-4 text-sm">
            <div className="flex items-start gap-3">
              <div className="w-8 h-8 rounded-lg bg-slate-800 border border-slate-700 flex items-center justify-center shrink-0 text-indigo-400">
                <Icon name="message-square" className="w-4 h-4" />
              </div>
              <div>
                <p className="font-semibold text-white">Private & Group Chats</p>
                <p className="text-slate-400 text-xs">
                  Admin messages individual members or creates targeted groups.
                </p>
              </div>
            </div>
            <div className="flex items-start gap-3">
              <div className="w-8 h-8 rounded-lg bg-slate-800 border border-slate-700 flex items-center justify-center shrink-0 text-emerald-400">
                <Icon name="paperclip" className="w-4 h-4" />
              </div>
              <div>
                <p className="font-semibold text-white">All File Formats (Max 10 MB)</p>
                <p className="text-slate-400 text-xs">
                  Attach any file type up to 10 MB with instant download.
                </p>
              </div>
            </div>
          </div>
        </div>

        <div className="pt-8 mt-8 border-t border-slate-800 flex items-center justify-between text-xs text-slate-400">
          <span>{portalSettings.departmentTagline}</span>
          <span>Authorized Access</span>
        </div>
      </div>

      <div className="lg:w-7/12 flex items-center justify-center p-6 sm:p-10">
        <div className="w-full max-w-md bg-white rounded-2xl shadow-sm border border-slate-200 p-6 sm:p-8">
          <div className="mb-6">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-indigo-50 text-indigo-700 mb-3">
              <Icon name="key-round" className="w-3.5 h-3.5" />
              Portal Sign In
            </span>
            <h2 className="text-2xl font-bold text-slate-900">Sign In</h2>
            <p className="text-sm text-slate-500 mt-1">
              Enter your assigned username and password.
            </p>
          </div>

          {errorMsg && (
            <div className="mb-5 p-3.5 rounded-xl bg-red-50 border border-red-200 flex items-start gap-2.5 text-xs text-red-700">
              <Icon name="alert-triangle" className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
              <span>{errorMsg}</span>
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="block text-xs font-semibold uppercase tracking-wider text-slate-600 mb-1.5">
                Username
              </label>
              <input
                type="text"
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="Enter username"
                className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold uppercase tracking-wider text-slate-600 mb-1.5">
                Password
              </label>
              <div className="relative">
                <input
                  type={showPass ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full pl-3.5 pr-10 py-2.5 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
                <button
                  type="button"
                  onClick={() => setShowPass(!showPass)}
                  className="absolute inset-y-0 right-0 pr-3 flex items-center text-slate-400 hover:text-slate-600"
                >
                  <Icon name={showPass ? 'eye-off' : 'eye'} className="w-4 h-4" />
                </button>
              </div>
            </div>

            <button
              type="submit"
              className="w-full py-2.5 px-4 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-sm shadow-xs transition flex items-center justify-center gap-2 mt-2"
            >
              <span>Sign In</span>
              <Icon name="arrow-right" className="w-4 h-4" />
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}

// Main Authenticated Workspace Shell
function WorkspaceShell({
  currentUser,
  users,
  groups,
  messages,
  announcements,
  activityLogs,
  portalSettings,
  mutate,
  sendMessage,
  markRead,
  downloadAttachment,
  onLogout,
  showToast,
}) {
  const isAdmin = currentUser.role === 'admin';
  const [activeTab, setActiveTab] = useState('chats');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [showProfileModal, setShowProfileModal] = useState(false);

  const unreadCount = useMemo(() => {
    return messages.filter((m) => isMessageUnreadForUser(m, currentUser.id, groups)).length;
  }, [messages, groups, currentUser.id]);

  const myAssignedGroups = useMemo(() => {
    return groups.filter((g) => isAdmin || g.memberIds.includes(currentUser.id));
  }, [groups, isAdmin, currentUser.id]);

  const navItems = [
    {
      id: 'chats',
      label: 'Chats & Groups',
      icon: 'message-square',
      badge: unreadCount > 0 ? unreadCount : null,
    },
    { id: 'announcements', label: 'Announcements', icon: 'megaphone', badge: announcements.length },
    ...(isAdmin
      ? [
          {
            id: 'members',
            label: 'Team Members',
            icon: 'users',
            badge: users.filter((u) => u.role === 'member').length,
          },
          { id: 'activity', label: 'Activity & Attendance', icon: 'clipboard-list', badge: null },
        ]
      : []),
    { id: 'settings', label: 'Settings', icon: 'settings', badge: null },
  ];

  return (
    <div className="h-screen flex flex-col overflow-hidden bg-slate-50">
      <header className="h-14 bg-white border-b border-slate-200 px-4 flex items-center justify-between shrink-0 z-20">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => setMobileNavOpen(!mobileNavOpen)}
            className="lg:hidden p-2 rounded-lg text-slate-600 hover:bg-slate-100"
          >
            <Icon name="menu" className="w-5 h-5" />
          </button>
          <div className="w-8 h-8 rounded-lg bg-indigo-600 flex items-center justify-center text-white">
            <Icon name="shield-check" className="w-4 h-4" />
          </div>
          <div className="flex items-center gap-2">
            <span className="font-bold text-sm sm:text-base text-slate-900 tracking-tight">
              {portalSettings.portalName}
            </span>
            <span
              className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider ${
                isAdmin ? 'bg-indigo-100 text-indigo-700' : 'bg-emerald-100 text-emerald-700'
              }`}
            >
              {isAdmin ? 'Admin' : 'Team Member'}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-slate-50 border border-slate-200">
          <span className="w-2 h-2 rounded-full bg-emerald-500" />
          <span className="text-xs font-semibold text-slate-700">{currentUser.fullName}</span>
        </div>
      </header>

      <div className="flex-1 flex overflow-hidden relative">
        <aside
          className={`${
            mobileNavOpen ? 'translate-x-0' : '-translate-x-full'
          } lg:translate-x-0 fixed lg:static inset-y-14 left-0 z-30 w-64 bg-white border-r border-slate-200 flex flex-col justify-between transition-transform duration-200`}
        >
          <div className="p-3 space-y-1 overflow-y-auto">
            <div className="px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              Workspace
            </div>
            {navItems.map((item) => {
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setActiveTab(item.id);
                    setMobileNavOpen(false);
                  }}
                  className={`w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-sm font-medium transition ${
                    active
                      ? 'bg-indigo-600 text-white shadow-2xs'
                      : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  }`}
                >
                  <span className="flex items-center gap-2.5">
                    <Icon name={item.icon} className="w-4 h-4" />
                    <span>{item.label}</span>
                  </span>
                  {item.badge !== null && (
                    <span
                      className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${
                        active ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-600'
                      }`}
                    >
                      {item.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {/* Bottom-left profile trigger + single Logout button */}
          <div className="p-3 border-t border-slate-200 bg-slate-50/80 space-y-2">
            <button
              type="button"
              onClick={() => setShowProfileModal(true)}
              className="w-full text-left p-2.5 rounded-xl bg-white hover:bg-indigo-50/60 border border-slate-200 hover:border-indigo-200 transition flex items-center gap-2.5"
            >
              <div className="w-9 h-9 rounded-xl bg-indigo-600 text-white font-bold text-xs flex items-center justify-center shrink-0">
                {currentUser.fullName
                  .split(' ')
                  .map((n) => n[0])
                  .join('')
                  .slice(0, 2)
                  .toUpperCase()}
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-xs font-bold text-slate-900 truncate">{currentUser.fullName}</div>
                <div className="text-[11px] text-slate-500 truncate">
                  @{currentUser.username} • {isAdmin ? 'Admin' : 'Team Member'}
                </div>
              </div>
              <Icon name="chevron-right" className="w-4 h-4 text-slate-400 shrink-0" />
            </button>

            <button
              type="button"
              onClick={onLogout}
              className="w-full py-2 px-3 rounded-xl bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 text-xs font-semibold transition flex items-center justify-center gap-1.5"
            >
              <Icon name="log-out" className="w-3.5 h-3.5" />
              <span>Logout</span>
            </button>
          </div>
        </aside>

        {mobileNavOpen && (
          <div
            onClick={() => setMobileNavOpen(false)}
            className="fixed inset-0 bg-slate-900/30 z-20 lg:hidden"
          />
        )}

        <main className="flex-1 overflow-hidden flex flex-col bg-slate-50">
          {activeTab === 'chats' && (
            <ChatModule
              currentUser={currentUser}
              users={users}
              groups={groups}
              messages={messages}
              mutate={mutate}
              sendMessage={sendMessage}
              markRead={markRead}
              downloadAttachment={downloadAttachment}
              showToast={showToast}
            />
          )}

          {activeTab === 'announcements' && (
            <AnnouncementsModule
              currentUser={currentUser}
              announcements={announcements}
              mutate={mutate}
              showToast={showToast}
            />
          )}

          {activeTab === 'members' && isAdmin && (
            <TeamManagementModule
              users={users}
              mutate={mutate}
              showToast={showToast}
            />
          )}

          {activeTab === 'activity' && isAdmin && (
            <ActivityLogModule
              users={users}
              activityLogs={activityLogs}
              showToast={showToast}
            />
          )}

          {activeTab === 'settings' && (
            <SettingsModule
              currentUser={currentUser}
              users={users}
              assignedGroups={myAssignedGroups}
              portalSettings={portalSettings}
              mutate={mutate}
              showToast={showToast}
            />
          )}
        </main>
      </div>

      {showProfileModal && (
        <UserProfileModal
          currentUser={currentUser}
          assignedGroups={myAssignedGroups}
          onClose={() => setShowProfileModal(false)}
        />
      )}
    </div>
  );
}

// Profile Modal showing account details and assigned groups (no password reset for team members)
function UserProfileModal({ currentUser, assignedGroups, onClose }) {
  const isAdmin = currentUser.role === 'admin';
  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-xl border border-slate-200 space-y-5">
        <div className="flex items-center justify-between pb-3 border-b border-slate-100">
          <div>
            <h3 className="font-bold text-slate-900 text-base">{currentUser.fullName}</h3>
            <p className="text-xs text-slate-500">Account Details & Assigned Groups</p>
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-700">
            <Icon name="x" className="w-5 h-5" />
          </button>
        </div>

        <div className="grid grid-cols-2 gap-3 text-xs">
          <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
            <span className="text-[10px] font-semibold uppercase text-slate-400 block">Username</span>
            <span className="font-mono font-semibold text-slate-800 mt-0.5 block">
              @{currentUser.username}
            </span>
          </div>
          <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
            <span className="text-[10px] font-semibold uppercase text-slate-400 block">Role</span>
            <span className="font-semibold text-indigo-700 mt-0.5 block">
              {isAdmin ? 'Administrator' : 'Team Member'}
            </span>
          </div>
          <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
            <span className="text-[10px] font-semibold uppercase text-slate-400 block">Department</span>
            <span className="font-semibold text-slate-800 mt-0.5 block">{currentUser.department}</span>
          </div>
          <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
            <span className="text-[10px] font-semibold uppercase text-slate-400 block">Status</span>
            <span className="font-semibold text-emerald-700 mt-0.5 block">Active</span>
          </div>
        </div>

        <div>
          <div className="text-xs font-bold text-slate-800 mb-2">
            Assigned Groups ({assignedGroups.length})
          </div>
          {assignedGroups.length === 0 ? (
            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-500">
              No groups assigned yet.
            </div>
          ) : (
            <div className="max-h-36 overflow-y-auto space-y-1.5">
              {assignedGroups.map((grp) => (
                <div
                  key={grp.id}
                  className="p-2.5 rounded-xl bg-indigo-50/60 border border-indigo-100 flex items-center justify-between text-xs"
                >
                  <span className="font-semibold text-indigo-950 truncate">{grp.name}</span>
                  <span className="text-[11px] text-indigo-700 font-semibold shrink-0 ml-2">
                    {grp.memberIds.length} members
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {!isAdmin && (
          <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-[11px] text-amber-900">
            Password resets are restricted to your Administrator.
          </div>
        )}

        <div className="flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

// Private & Group Chat Module (per-contact and per-group WhatsApp-style unread badges)
function ChatModule({
  currentUser,
  users,
  groups,
  messages,
  mutate,
  sendMessage,
  markRead,
  downloadAttachment,
  showToast,
}) {
  const isAdmin = currentUser.role === 'admin';
  const [selectedChat, setSelectedChat] = useState(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [messageText, setMessageText] = useState('');
  const [pendingFile, setPendingFile] = useState(null);
  const [showCreateGroup, setShowCreateGroup] = useState(false);
  const [showGroupInfo, setShowGroupInfo] = useState(false);

  const messagesEndRef = useRef(null);
  const fileInputRef = useRef(null);

  // Team members only see Admin DM + assigned groups (no other members' contacts or presence dots)
  const privateContacts = useMemo(() => {
    return users
      .filter((u) => {
        if (u.id === currentUser.id || u.status === 'deactivated') return false;
        return isAdmin ? u.role === 'member' : u.role === 'admin';
      })
      .sort((a, b) => a.fullName.localeCompare(b.fullName));
  }, [users, currentUser.id, isAdmin]);

  const myGroups = useMemo(() => {
    return groups.filter((g) => isAdmin || g.memberIds.includes(currentUser.id));
  }, [groups, isAdmin, currentUser.id]);

  // Compute unread message counts per private contact and per group
  const unreadByChat = useMemo(() => {
    const privateCounts = {};
    const groupCounts = {};

    messages.forEach((m) => {
      if (!isMessageUnreadForUser(m, currentUser.id, groups)) return;
      if (m.chatType === 'private' && m.targetId === currentUser.id) {
        privateCounts[m.senderId] = (privateCounts[m.senderId] || 0) + 1;
      } else if (m.chatType === 'group') {
        groupCounts[m.targetId] = (groupCounts[m.targetId] || 0) + 1;
      }
    });

    return { privateCounts, groupCounts };
  }, [messages, groups, currentUser.id]);

  useEffect(() => {
    if (selectedChat) {
      if (selectedChat.type === 'group' && !myGroups.some((g) => g.id === selectedChat.id)) {
        setShowGroupInfo(false);
        if (privateContacts.length > 0) setSelectedChat({ type: 'private', id: privateContacts[0].id });
        else if (myGroups.length > 0) setSelectedChat({ type: 'group', id: myGroups[0].id });
        else setSelectedChat(null);
      }
      return;
    }
    if (privateContacts.length > 0) setSelectedChat({ type: 'private', id: privateContacts[0].id });
    else if (myGroups.length > 0) setSelectedChat({ type: 'group', id: myGroups[0].id });
  }, [privateContacts, myGroups, selectedChat]);

  const activeMessages = useMemo(() => {
    if (!selectedChat) return [];
    return messages.filter((m) => {
      if (selectedChat.type === 'group') return m.chatType === 'group' && m.targetId === selectedChat.id;
      return (
        m.chatType === 'private' &&
        ((m.senderId === currentUser.id && m.targetId === selectedChat.id) ||
          (m.senderId === selectedChat.id && m.targetId === currentUser.id))
      );
    });
  }, [messages, selectedChat, currentUser.id]);

  // Mark incoming messages in open chat as read immediately
  useEffect(() => {
    if (!selectedChat) return;
    const unreadIds = messages
      .filter((m) => {
        if (!isMessageUnreadForUser(m, currentUser.id, groups)) return false;
        if (selectedChat.type === 'group') {
          return m.chatType === 'group' && m.targetId === selectedChat.id;
        }
        return m.chatType === 'private' && m.senderId === selectedChat.id && m.targetId === currentUser.id;
      })
      .map((m) => m.id);

    if (unreadIds.length > 0) markRead(unreadIds);
  }, [messages, selectedChat, currentUser.id, groups]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [activeMessages.length]);

  const handleFilePick = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > MAX_FILE_SIZE_BYTES) {
      showToast(`"${file.name}" exceeds the 10 MB limit (${formatBytes(file.size)}).`, 'error');
      e.target.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      setPendingFile({
        name: file.name,
        size: file.size,
        type: file.type || 'application/octet-stream',
        dataUrl: reader.result,
      });
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const handleSendMessage = async (e) => {
    e.preventDefault();
    if (!selectedChat || (!messageText.trim() && !pendingFile)) return;
    const text = messageText.trim();
    const file = pendingFile;
    setMessageText('');
    setPendingFile(null);
    const ok = await sendMessage({
      id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
      chatType: selectedChat.type,
      targetId: selectedChat.id,
      senderId: currentUser.id,
      text,
      attachment: file,
      timestamp: new Date().toISOString(),
      readBy: [currentUser.id],
    });
    // Give the draft back if it could not be sent
    if (!ok) {
      setMessageText((current) => current || text);
      setPendingFile((current) => current || file);
    }
  };

  const handleAddGroupMembers = (groupId, memberIdsToAdd) => {
    if (!isAdmin || !memberIdsToAdd.length) return;
    mutate(
      'app_add_group_members',
      { p_group_id: groupId, p_member_ids: memberIdsToAdd },
      `Added ${memberIdsToAdd.length} member(s) to group.`
    );
  };

  const handleRemoveGroupMember = (groupId, memberIdToRemove) => {
    if (!isAdmin || memberIdToRemove === currentUser.id) return;
    mutate(
      'app_remove_group_member',
      { p_group_id: groupId, p_member_id: memberIdToRemove },
      'Member removed from group.',
      'info'
    );
  };

  const handleDeleteGroup = async (groupId) => {
    if (!isAdmin) return;
    const grp = groups.find((g) => g.id === groupId);
    const ok = await mutate(
      'app_delete_group',
      { p_group_id: groupId },
      `Deleted group "${grp?.name || 'Group'}".`,
      'info'
    );
    if (!ok) return;
    setShowGroupInfo(false);
    setSelectedChat(
      privateContacts.length > 0 ? { type: 'private', id: privateContacts[0].id } : null
    );
  };

  const activePartner =
    selectedChat?.type === 'private' ? users.find((u) => u.id === selectedChat.id) : null;
  const activeGroup =
    selectedChat?.type === 'group' ? groups.find((g) => g.id === selectedChat.id) : null;

  return (
    <div className="flex-1 flex overflow-hidden">
      <div className="w-full sm:w-80 bg-white border-r border-slate-200 flex flex-col shrink-0">
        <div className="p-3.5 border-b border-slate-100 space-y-2.5">
          <div className="flex items-center justify-between">
            <h2 className="font-bold text-slate-900 text-sm">Chats & Groups</h2>
            {isAdmin && (
              <button
                type="button"
                onClick={() => setShowCreateGroup(true)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold"
              >
                <Icon name="plus" className="w-3.5 h-3.5" />
                <span>New Group</span>
              </button>
            )}
          </div>
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search..."
            className="w-full px-3 py-1.5 rounded-lg bg-slate-100 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-400"
          />
        </div>

        <div className="flex-1 overflow-y-auto p-2.5 space-y-5">
          <div>
            <div className="px-2 mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              Groups ({myGroups.length})
            </div>
            <div className="space-y-1">
              {myGroups
                .filter((g) => g.name.toLowerCase().includes(searchQuery.toLowerCase()))
                .map((grp) => {
                  const isSelected = selectedChat?.type === 'group' && selectedChat.id === grp.id;
                  const grpUnread = unreadByChat.groupCounts[grp.id] || 0;
                  return (
                    <button
                      key={grp.id}
                      type="button"
                      onClick={() => setSelectedChat({ type: 'group', id: grp.id })}
                      className={`w-full text-left px-3 py-2.5 rounded-xl flex items-center justify-between gap-2 transition ${
                        isSelected
                          ? 'bg-indigo-50 border border-indigo-200 text-indigo-950'
                          : 'hover:bg-slate-50 text-slate-700'
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className="w-9 h-9 rounded-xl bg-slate-100 text-slate-600 flex items-center justify-center shrink-0">
                          <Icon name="users" className="w-4 h-4" />
                        </div>
                        <div className="min-w-0">
                          <div className={`text-xs truncate ${grpUnread > 0 ? 'font-bold text-slate-950' : 'font-semibold'}`}>
                            {grp.name}
                          </div>
                          <div className="text-[11px] text-slate-400">{grp.memberIds.length} members</div>
                        </div>
                      </div>
                      {grpUnread > 0 && (
                        <span className="min-w-5 h-5 px-1.5 rounded-full bg-emerald-600 text-white text-[11px] font-bold flex items-center justify-center shrink-0">
                          {grpUnread > 99 ? '99+' : grpUnread}
                        </span>
                      )}
                    </button>
                  );
                })}
            </div>
          </div>

          <div>
            <div className="px-2 mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              {isAdmin ? `Team Members (${privateContacts.length})` : 'Admin Direct Chat'}
            </div>
            <div className="space-y-1">
              {privateContacts
                .filter(
                  (u) =>
                    u.fullName.toLowerCase().includes(searchQuery.toLowerCase()) ||
                    u.username.toLowerCase().includes(searchQuery.toLowerCase())
                )
                .map((user) => {
                  const isSelected = selectedChat?.type === 'private' && selectedChat.id === user.id;
                  const contactUnread = unreadByChat.privateCounts[user.id] || 0;
                  return (
                    <button
                      key={user.id}
                      type="button"
                      onClick={() => setSelectedChat({ type: 'private', id: user.id })}
                      className={`w-full text-left px-3 py-2.5 rounded-xl flex items-center justify-between gap-2 transition ${
                        isSelected
                          ? 'bg-indigo-50 border border-indigo-200 text-indigo-950'
                          : 'hover:bg-slate-50 text-slate-700'
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className="relative shrink-0">
                          <div className="w-9 h-9 rounded-full bg-slate-200 text-slate-700 font-bold text-xs flex items-center justify-center">
                            {user.fullName.slice(0, 2).toUpperCase()}
                          </div>
                          {isAdmin && (
                            <span
                              className={`absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full ring-2 ring-white ${
                                user.isOnline ? 'bg-emerald-500' : 'bg-red-500'
                              }`}
                            />
                          )}
                        </div>
                        <div className="min-w-0">
                          <div className={`text-xs truncate ${contactUnread > 0 ? 'font-bold text-slate-950' : 'font-semibold'}`}>
                            {user.fullName}
                          </div>
                          <div className="text-[11px] text-slate-400 truncate">
                            {isAdmin ? (user.isOnline ? 'Online' : 'Offline') : user.department}
                          </div>
                        </div>
                      </div>
                      {contactUnread > 0 && (
                        <span className="min-w-5 h-5 px-1.5 rounded-full bg-emerald-600 text-white text-[11px] font-bold flex items-center justify-center shrink-0">
                          {contactUnread > 99 ? '99+' : contactUnread}
                        </span>
                      )}
                    </button>
                  );
                })}
            </div>
          </div>
        </div>
      </div>

      <div className="flex-1 flex flex-col bg-slate-50 min-w-0">
        {selectedChat ? (
          <>
            <div className="h-14 bg-white border-b border-slate-200 px-5 flex items-center justify-between shrink-0">
              {activePartner ? (
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-9 h-9 rounded-full bg-indigo-100 text-indigo-700 font-bold text-xs flex items-center justify-center">
                    {activePartner.fullName.slice(0, 2).toUpperCase()}
                  </div>
                  <div className="min-w-0">
                    <h3 className="font-bold text-sm text-slate-900 truncate">
                      {activePartner.fullName}
                    </h3>
                    <p className="text-xs text-slate-500 truncate">
                      @{activePartner.username} • {activePartner.department}
                    </p>
                  </div>
                </div>
              ) : activeGroup ? (
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-9 h-9 rounded-xl bg-indigo-600 text-white flex items-center justify-center shrink-0">
                    <Icon name="users" className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <h3 className="font-bold text-sm text-slate-900 truncate">
                        {activeGroup.name}
                      </h3>
                      <button
                        type="button"
                        onClick={() => setShowGroupInfo(true)}
                        className="px-2.5 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 text-xs font-semibold inline-flex items-center gap-1"
                      >
                        <Icon name="info" className="w-3.5 h-3.5" />
                        <span>Group Info</span>
                      </button>
                    </div>
                    <p className="text-xs text-slate-500 truncate">
                      {activeGroup.memberIds.length} members
                    </p>
                  </div>
                </div>
              ) : null}

              <span className="hidden md:inline-flex items-center gap-1 text-[11px] text-slate-500 bg-slate-100 px-2.5 py-1 rounded-lg">
                <Icon name="paperclip" className="w-3.5 h-3.5 text-indigo-600" />
                <span>All files • Max 10 MB</span>
              </span>
            </div>

            <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
              {activeMessages.length === 0 ? (
                <div className="h-full flex items-center justify-center text-xs text-slate-400">
                  No messages in this conversation yet.
                </div>
              ) : (
                activeMessages.map((msg) => {
                  const isMine = msg.senderId === currentUser.id;
                  const sender = users.find((u) => u.id === msg.senderId);
                  return (
                    <div
                      key={msg.id}
                      className={`flex flex-col ${isMine ? 'items-end' : 'items-start'}`}
                    >
                      <div className="flex items-center gap-2 mb-1 px-1 text-[11px] text-slate-500">
                        <span className="font-semibold">
                          {isMine ? 'You' : sender?.fullName || 'User'}
                        </span>
                        <span>{formatTimeOnly(msg.timestamp)}</span>
                      </div>

                      <div
                        className={`max-w-md sm:max-w-lg rounded-2xl px-4 py-2.5 text-sm ${
                          isMine
                            ? 'bg-indigo-600 text-white rounded-br-sm'
                            : 'bg-white border border-slate-200 text-slate-800 rounded-bl-sm'
                        }`}
                      >
                        {msg.text && (
                          <p className="whitespace-pre-wrap leading-relaxed">{msg.text}</p>
                        )}
                        {msg.attachment && (
                          <div className="mt-2 p-2.5 rounded-xl bg-black/10 flex items-center justify-between gap-3">
                            <div className="min-w-0">
                              <div className="text-xs font-semibold truncate">
                                {msg.attachment.name}
                              </div>
                              <div className="text-[10px] opacity-80">
                                {formatBytes(msg.attachment.size)}
                              </div>
                            </div>
                            <a
                              href="#"
                              onClick={(e) => {
                                e.preventDefault();
                                downloadAttachment(msg.id, msg.attachment);
                              }}
                              className="px-2.5 py-1 rounded-lg bg-white text-indigo-700 text-xs font-semibold shrink-0"
                            >
                              Download
                            </a>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
              <div ref={messagesEndRef} />
            </div>

            {pendingFile && (
              <div className="px-4 py-2 bg-indigo-50 border-t border-indigo-100 flex items-center justify-between text-xs">
                <span className="font-semibold text-indigo-900 truncate">
                  {pendingFile.name} ({formatBytes(pendingFile.size)})
                </span>
                <button
                  type="button"
                  onClick={() => setPendingFile(null)}
                  className="text-red-600 font-semibold"
                >
                  Remove
                </button>
              </div>
            )}

            <form
              onSubmit={handleSendMessage}
              className="p-3 bg-white border-t border-slate-200 flex items-center gap-2"
            >
              <input
                ref={fileInputRef}
                type="file"
                accept="*/*"
                onChange={handleFilePick}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="p-2.5 rounded-xl text-slate-500 hover:text-indigo-600 hover:bg-indigo-50"
                title="Attach any file (Max 10 MB)"
              >
                <Icon name="paperclip" className="w-5 h-5" />
              </button>
              <input
                type="text"
                value={messageText}
                onChange={(e) => setMessageText(e.target.value)}
                placeholder="Type a message..."
                className="flex-1 px-4 py-2.5 rounded-xl bg-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-400"
              />
              <button
                type="submit"
                disabled={!messageText.trim() && !pendingFile}
                className="px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white font-semibold text-sm"
              >
                Send
              </button>
            </form>
          </>
        ) : (
          <div className="flex-1 flex items-center justify-center text-xs text-slate-400">
            Select a chat or group to begin.
          </div>
        )}
      </div>

      {showCreateGroup && isAdmin && (
        <CreateGroupModal
          currentUser={currentUser}
          users={users}
          onClose={() => setShowCreateGroup(false)}
          onCreate={async (name, description, selectedMemberIds) => {
            const groupId = `grp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
            setShowCreateGroup(false);
            const ok = await mutate(
              'app_create_group',
              {
                p_id: groupId,
                p_name: name,
                p_description: description,
                p_member_ids: selectedMemberIds,
              },
              `Group "${name}" created.`
            );
            if (ok) setSelectedChat({ type: 'group', id: groupId });
          }}
        />
      )}

      {showGroupInfo && activeGroup && (
        <GroupInfoModal
          group={activeGroup}
          users={users}
          currentUser={currentUser}
          isAdmin={isAdmin}
          onClose={() => setShowGroupInfo(false)}
          onAddMembers={(ids) => handleAddGroupMembers(activeGroup.id, ids)}
          onRemoveMember={(memberId) => handleRemoveGroupMember(activeGroup.id, memberId)}
          onDeleteGroup={() => handleDeleteGroup(activeGroup.id)}
        />
      )}
    </div>
  );
}

// Group Info Modal (members list, add/remove members, and delete group)
function GroupInfoModal({
  group,
  users,
  currentUser,
  isAdmin,
  onClose,
  onAddMembers,
  onRemoveMember,
  onDeleteGroup,
}) {
  const [selectedToAdd, setSelectedToAdd] = useState([]);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const groupMembers = useMemo(
    () => group.memberIds.map((id) => users.find((u) => u.id === id)).filter(Boolean),
    [group.memberIds, users]
  );

  const availableToAdd = useMemo(
    () =>
      users.filter(
        (u) => u.role === 'member' && u.status === 'active' && !group.memberIds.includes(u.id)
      ),
    [users, group.memberIds]
  );

  const toggleAdd = (id) => {
    setSelectedToAdd((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-xl border border-slate-200 space-y-5 max-h-[90vh] overflow-y-auto">
        <div className="flex items-start justify-between pb-3 border-b border-slate-100">
          <div>
            <h3 className="font-bold text-slate-900 text-base">{group.name}</h3>
            <p className="text-xs text-slate-500">
              {group.description || 'Group members and controls'}
            </p>
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-700">
            <Icon name="x" className="w-5 h-5" />
          </button>
        </div>

        <div>
          <div className="text-xs font-bold text-slate-800 mb-2">
            Members in Group ({groupMembers.length})
          </div>
          <div className="max-h-40 overflow-y-auto border border-slate-200 rounded-xl divide-y divide-slate-100">
            {groupMembers.map((member) => {
              const canRemove =
                isAdmin && member.id !== currentUser.id && member.role === 'member';
              return (
                <div
                  key={member.id}
                  className="px-3.5 py-2 flex items-center justify-between text-xs"
                >
                  <div>
                    <div className="font-semibold text-slate-900">{member.fullName}</div>
                    <div className="text-[11px] text-slate-400">@{member.username}</div>
                  </div>
                  {canRemove && (
                    <button
                      type="button"
                      onClick={() => onRemoveMember(member.id)}
                      className="px-2 py-1 rounded-lg bg-red-50 hover:bg-red-100 text-red-700 text-[11px] font-semibold"
                    >
                      Remove
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {isAdmin && availableToAdd.length > 0 && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!selectedToAdd.length) return;
              onAddMembers(selectedToAdd);
              setSelectedToAdd([]);
            }}
            className="space-y-2 pt-2 border-t border-slate-100"
          >
            <div className="text-xs font-bold text-slate-800">Add Team Members</div>
            <div className="max-h-32 overflow-y-auto border border-slate-200 rounded-xl divide-y divide-slate-100">
              {availableToAdd.map((m) => (
                <label
                  key={m.id}
                  className="flex items-center gap-2.5 px-3.5 py-2 hover:bg-slate-50 cursor-pointer text-xs"
                >
                  <input
                    type="checkbox"
                    checked={selectedToAdd.includes(m.id)}
                    onChange={() => toggleAdd(m.id)}
                    className="rounded text-indigo-600"
                  />
                  <span className="font-semibold text-slate-800">{m.fullName}</span>
                  <span className="text-[11px] text-slate-400">@{m.username}</span>
                </label>
              ))}
            </div>
            <div className="flex justify-end">
              <button
                type="submit"
                disabled={!selectedToAdd.length}
                className="px-3.5 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white text-xs font-semibold"
              >
                Add Selected ({selectedToAdd.length})
              </button>
            </div>
          </form>
        )}

        {isAdmin && (
          <div className="pt-3 border-t border-slate-100 flex items-center justify-between gap-2">
            {!confirmDelete ? (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="px-3.5 py-2 rounded-xl bg-red-50 hover:bg-red-100 text-red-700 text-xs font-semibold"
              >
                Delete Group
              </button>
            ) : (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onDeleteGroup}
                  className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-bold"
                >
                  Confirm Delete
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="text-xs text-slate-500"
                >
                  Cancel
                </button>
              </div>
            )}
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-semibold"
            >
              Done
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// Create Group Modal (Admin only)
function CreateGroupModal({ currentUser, users, onClose, onCreate }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [selectedIds, setSelectedIds] = useState([]);

  const activeMembers = users.filter((u) => u.id !== currentUser.id && u.status === 'active');

  const toggleMember = (id) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    if (!name.trim() || selectedIds.length === 0) return;
    onCreate(name.trim(), description.trim(), selectedIds);
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-xl border border-slate-200">
        <div className="flex items-center justify-between pb-3 border-b border-slate-100">
          <h3 className="font-bold text-slate-900 text-base">Create Team Group</h3>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-700">
            <Icon name="x" className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-4 space-y-4">
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">Group Name *</label>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Release Team"
              className="w-full px-3.5 py-2 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">Description</label>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Optional group note"
              className="w-full px-3.5 py-2 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1.5">
              Select Members ({selectedIds.length}) *
            </label>
            <div className="max-h-40 overflow-y-auto border border-slate-200 rounded-xl divide-y divide-slate-100">
              {activeMembers.map((m) => (
                <label
                  key={m.id}
                  className="flex items-center justify-between px-3.5 py-2 hover:bg-slate-50 cursor-pointer text-xs"
                >
                  <span className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={selectedIds.includes(m.id)}
                      onChange={() => toggleMember(m.id)}
                      className="rounded text-indigo-600"
                    />
                    <span className="font-semibold text-slate-800">{m.fullName}</span>
                  </span>
                  <span className="text-[11px] text-slate-400">@{m.username}</span>
                </label>
              ))}
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl border border-slate-200 text-xs font-semibold"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!name.trim() || selectedIds.length === 0}
              className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white text-xs font-semibold"
            >
              Create Group
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// Announcements Module (Admin publishes/deletes, Team Members view)
function AnnouncementsModule({ currentUser, announcements, mutate, showToast }) {
  const isAdmin = currentUser.role === 'admin';
  const [title, setTitle] = useState('');
  const [priority, setPriority] = useState('Info');
  const [content, setContent] = useState('');

  const publishingRef = useRef(false);

  const handlePublish = async (e) => {
    e.preventDefault();
    if (!title.trim() || !content.trim() || publishingRef.current) return;
    publishingRef.current = true;
    const ok = await mutate(
      'app_publish_announcement',
      { p_title: title.trim(), p_priority: priority, p_content: content.trim() },
      'Announcement published.'
    );
    publishingRef.current = false;
    if (!ok) return;
    setTitle('');
    setContent('');
    setPriority('Info');
  };

  return (
    <div className="flex-1 overflow-y-auto p-4 sm:p-8">
      <div className="max-w-4xl mx-auto space-y-6">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Announcements</h1>
          <p className="text-xs text-slate-500 mt-1">
            {isAdmin ? 'Post updates to all team members.' : 'Official notices from Admin.'}
          </p>
        </div>

        {isAdmin && (
          <form
            onSubmit={handlePublish}
            className="bg-white rounded-2xl border border-slate-200 p-5 space-y-4"
          >
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2">
                <label className="block text-xs font-semibold text-slate-600 mb-1">Title *</label>
                <input
                  type="text"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  className="w-full px-3.5 py-2 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">Priority</label>
                <select
                  value={priority}
                  onChange={(e) => setPriority(e.target.value)}
                  className="w-full px-3.5 py-2 rounded-xl border border-slate-300 text-sm bg-white"
                >
                  <option value="Info">Info</option>
                  <option value="Urgent">Urgent</option>
                  <option value="Event">Event</option>
                </select>
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">Details *</label>
              <textarea
                rows="3"
                required
                value={content}
                onChange={(e) => setContent(e.target.value)}
                className="w-full px-3.5 py-2 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold"
              >
                Publish Announcement
              </button>
            </div>
          </form>
        )}

        <div className="space-y-3">
          {announcements.map((ann) => (
            <div
              key={ann.id}
              className="bg-white rounded-2xl border border-slate-200 p-5 space-y-2"
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-indigo-50 text-indigo-700 mr-2">
                    {ann.priority}
                  </span>
                  <span className="font-bold text-base text-slate-900">{ann.title}</span>
                  <div className="text-xs text-slate-400 mt-0.5">
                    {ann.authorName} • {formatDateTime(ann.createdAt)}
                  </div>
                </div>
                {isAdmin && (
                  <button
                    type="button"
                    onClick={() => {
                      mutate('app_delete_announcement', { p_id: ann.id }, 'Announcement deleted.', 'info');
                    }}
                    className="text-xs text-red-600 hover:underline font-semibold"
                  >
                    Delete
                  </button>
                )}
              </div>
              <p className="text-sm text-slate-700 whitespace-pre-wrap">{ann.content}</p>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// Team Member Management (Admin only: create member without email, reset password, deactivate -> Activate & Delete)
function TeamManagementModule({ users, mutate, showToast }) {
  const [fullName, setFullName] = useState('');
  const [username, setUsername] = useState('');
  const [department, setDepartment] = useState('Engineering');
  const [password, setPassword] = useState('');
  const [resetTarget, setResetTarget] = useState(null);
  const [newMemberPass, setNewMemberPass] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);

  const teamMembers = users.filter((u) => u.role === 'member');

  const creatingRef = useRef(false);

  const handleCreateMember = async (e) => {
    e.preventDefault();
    const cleanUsername = normalizeUsername(username);
    if (!fullName.trim() || !cleanUsername || !password.trim() || creatingRef.current) return;
    if (users.some((u) => normalizeUsername(u.username) === cleanUsername)) {
      showToast(`Username "@${cleanUsername}" already exists.`, 'error');
      return;
    }

    creatingRef.current = true;
    const ok = await mutate(
      'app_create_member',
      {
        p_full_name: fullName.trim(),
        p_username: cleanUsername,
        p_department: department.trim(),
        p_password: password.trim(),
      },
      `Team Member "${fullName.trim()}" created (@${cleanUsername}).`
    );
    creatingRef.current = false;
    if (!ok) return;
    setFullName('');
    setUsername('');
    setPassword('');
  };

  const toggleStatus = (member) => {
    const nextStatus = member.status === 'active' ? 'deactivated' : 'active';
    setConfirmDeleteId(null);
    mutate(
      'app_set_member_status',
      { p_user_id: member.id, p_status: nextStatus },
      nextStatus === 'deactivated'
        ? `${member.fullName} deactivated (Activate & Delete options shown).`
        : `${member.fullName} activated.`,
      'info'
    );
  };

  const handleDeleteMember = (member) => {
    if (member.status !== 'deactivated') return;
    setConfirmDeleteId(null);
    mutate('app_delete_member', { p_user_id: member.id }, `Deleted "${member.fullName}".`, 'info');
  };

  return (
    <div className="flex-1 overflow-y-auto p-4 sm:p-8">
      <div className="max-w-5xl mx-auto space-y-6">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Team Members</h1>
          <p className="text-xs text-slate-500 mt-1">
            Create Team Member accounts without email. Delete appears only after deactivating an
            account.
          </p>
        </div>

        <form
          onSubmit={handleCreateMember}
          className="bg-white rounded-2xl border border-slate-200 p-5 space-y-4"
        >
          <div className="flex items-center justify-between">
            <span className="text-sm font-bold text-slate-800">Create Team Member</span>
            <span className="px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-600 text-[11px] font-semibold">
              Role: Team Member
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <input
              type="text"
              required
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              placeholder="Full Name *"
              className="px-3 py-2 rounded-xl border border-slate-300 text-sm"
            />
            <input
              type="text"
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="Username (e.g. karan.v) *"
              className="px-3 py-2 rounded-xl border border-slate-300 text-sm"
            />
            <input
              type="text"
              value={department}
              onChange={(e) => setDepartment(e.target.value)}
              placeholder="Department"
              className="px-3 py-2 rounded-xl border border-slate-300 text-sm"
            />
            <input
              type="text"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Password *"
              className="px-3 py-2 rounded-xl border border-slate-300 text-sm"
            />
          </div>
          <div className="flex justify-end">
            <button
              type="submit"
              className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold"
            >
              Add Team Member
            </button>
          </div>
        </form>

        <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-semibold uppercase text-slate-500">
                  <th className="py-3 px-4">Member</th>
                  <th className="py-3 px-4">Credentials</th>
                  <th className="py-3 px-4">Presence</th>
                  <th className="py-3 px-4">Account</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {teamMembers.map((member) => {
                  const isDeactivated = member.status === 'deactivated';
                  return (
                    <tr key={member.id}>
                      <td className="py-3 px-4">
                        <div className="font-semibold text-slate-900">{member.fullName}</div>
                        <div className="text-[11px] text-slate-400">{member.department}</div>
                      </td>
                      <td className="py-3 px-4 font-mono">
                        <div>@{member.username}</div>
                        <div className="text-[11px] text-slate-400">{member.password}</div>
                      </td>
                      <td className="py-3 px-4">
                        <span className="inline-flex items-center gap-1.5 font-semibold">
                          <span
                            className={`w-2.5 h-2.5 rounded-full ${
                              member.isOnline ? 'bg-emerald-500' : 'bg-red-500'
                            }`}
                          />
                          {member.isOnline ? 'Online' : 'Offline'}
                        </span>
                      </td>
                      <td className="py-3 px-4">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                            isDeactivated
                              ? 'bg-amber-100 text-amber-800'
                              : 'bg-indigo-50 text-indigo-700'
                          }`}
                        >
                          {isDeactivated ? 'Deactivated' : 'Active'}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right space-x-2">
                        <button
                          type="button"
                          onClick={() => {
                            setResetTarget(member);
                            setNewMemberPass(member.password);
                          }}
                          className="px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 font-semibold"
                        >
                          Reset Password
                        </button>

                        {!isDeactivated ? (
                          <button
                            type="button"
                            onClick={() => toggleStatus(member)}
                            className="px-2.5 py-1.5 rounded-lg bg-amber-100 hover:bg-amber-200 text-amber-900 font-semibold"
                          >
                            Deactivate
                          </button>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => toggleStatus(member)}
                              className="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-semibold"
                            >
                              Activate
                            </button>
                            {confirmDeleteId === member.id ? (
                              <>
                                <button
                                  type="button"
                                  onClick={() => handleDeleteMember(member)}
                                  className="px-2.5 py-1.5 rounded-lg bg-red-600 text-white font-bold"
                                >
                                  Confirm Delete
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteId(null)}
                                  className="text-xs text-slate-500"
                                >
                                  Cancel
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(member.id)}
                                className="px-2.5 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white font-semibold"
                              >
                                Delete
                              </button>
                            )}
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {resetTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-sm w-full p-6 shadow-xl border border-slate-200">
            <h3 className="font-bold text-slate-900 text-base">Reset Password</h3>
            <p className="text-xs text-slate-500 mt-1">
              Set new password for <strong>{resetTarget.fullName}</strong>.
            </p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (newMemberPass.trim().length < 4) {
                  showToast('Password must be at least 4 characters.', 'error');
                  return;
                }
                mutate(
                  'app_reset_password',
                  { p_user_id: resetTarget.id, p_password: newMemberPass.trim() },
                  `Updated password for ${resetTarget.fullName}.`
                );
                setResetTarget(null);
              }}
              className="mt-4 space-y-4"
            >
              <input
                type="text"
                required
                value={newMemberPass}
                onChange={(e) => setNewMemberPass(e.target.value)}
                className="w-full px-3.5 py-2 rounded-xl border border-slate-300 text-sm"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setResetTarget(null)}
                  className="px-3.5 py-2 rounded-xl border border-slate-200 text-xs font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-xl bg-indigo-600 text-white text-xs font-semibold"
                >
                  Save
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

// Activity & Attendance Log (Admin only, Team Members only, 1-Week & 1-Month CSV export)
function ActivityLogModule({ users, activityLogs, showToast }) {
  const [userFilter, setUserFilter] = useState('all');
  const [rangeFilter, setRangeFilter] = useState('30d');

  const teamMembersOnly = useMemo(() => users.filter((u) => u.role === 'member'), [users]);

  const filteredLogs = useMemo(() => {
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const cutoff =
      rangeFilter === '7d' ? now - 7 * dayMs : rangeFilter === '30d' ? now - 30 * dayMs : 0;

    return activityLogs.filter((log) => {
      if (log.role === 'admin' || log.userId === 'u_admin') return false;
      if (userFilter !== 'all' && log.userId !== userFilter) return false;
      if (cutoff > 0 && new Date(log.loginTime).getTime() < cutoff) return false;
      return true;
    });
  }, [activityLogs, userFilter, rangeFilter]);

  const handleDownloadReport = (periodKey) => {
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const days = periodKey === '1week' ? 7 : 30;
    const cutoff = now - days * dayMs;

    const records = activityLogs.filter((log) => {
      if (log.role === 'admin' || log.userId === 'u_admin') return false;
      if (userFilter !== 'all' && log.userId !== userFilter) return false;
      return new Date(log.loginTime).getTime() >= cutoff;
    });

    if (records.length === 0) {
      showToast('No team member attendance records found for this period.', 'error');
      return;
    }

    const headers = ['Team Member', 'Username', 'Date', 'Login Time', 'Logout Time', 'Duration'];
    const rows = records.map((r) => [
      `"${r.fullName}"`,
      `"${r.username}"`,
      `"${formatDateOnly(r.loginTime)}"`,
      `"${formatTimeOnly(r.loginTime)}"`,
      `"${r.logoutTime ? formatTimeOnly(r.logoutTime) : 'Active'}"`,
      `"${calculateDuration(r.loginTime, r.logoutTime)}"`,
    ]);

    const csvUri =
      'data:text/csv;charset=utf-8,' +
      encodeURIComponent([headers.join(','), ...rows.map((r) => r.join(','))].join('\n'));

    const link = document.createElement('a');
    link.href = csvUri;
    link.download = `Attendance_${periodKey}_${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showToast(`Downloaded ${periodKey === '1week' ? '1-Week' : '1-Month'} CSV report.`, 'success');
  };

  return (
    <div className="flex-1 overflow-y-auto p-4 sm:p-8">
      <div className="max-w-5xl mx-auto space-y-6">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <h1 className="text-xl font-bold text-slate-900">Activity & Attendance</h1>
            <p className="text-xs text-slate-500 mt-1">
              Team member login/logout dates, times, and durations (Admin records excluded).
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => handleDownloadReport('1week')}
              className="px-3.5 py-2 rounded-xl bg-white hover:bg-slate-50 border border-slate-300 text-xs font-semibold"
            >
              Download 1-Week Report
            </button>
            <button
              type="button"
              onClick={() => handleDownloadReport('1month')}
              className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold"
            >
              Download 1-Month Report
            </button>
          </div>
        </div>

        <div className="bg-white rounded-2xl border border-slate-200 p-4 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
          <select
            value={userFilter}
            onChange={(e) => setUserFilter(e.target.value)}
            className="px-3 py-1.5 rounded-xl border border-slate-300 text-xs bg-white"
          >
            <option value="all">All Team Members</option>
            {teamMembersOnly.map((u) => (
              <option key={u.id} value={u.id}>
                {u.fullName} (@{u.username})
              </option>
            ))}
          </select>

          <div className="flex gap-1 bg-slate-100 p-1 rounded-xl">
            {[
              { id: '7d', label: '1 Week' },
              { id: '30d', label: '1 Month' },
              { id: 'all', label: 'All' },
            ].map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setRangeFilter(tab.id)}
                className={`px-3 py-1 rounded-lg text-xs font-semibold ${
                  rangeFilter === tab.id ? 'bg-white text-indigo-700 shadow-2xs' : 'text-slate-600'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-semibold uppercase text-slate-500">
                  <th className="py-3 px-4">Team Member</th>
                  <th className="py-3 px-4">Date</th>
                  <th className="py-3 px-4">Login Time</th>
                  <th className="py-3 px-4">Logout Time</th>
                  <th className="py-3 px-4">Duration</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {filteredLogs.length === 0 ? (
                  <tr>
                    <td colSpan="5" className="py-8 text-center text-slate-400">
                      No records found.
                    </td>
                  </tr>
                ) : (
                  filteredLogs.map((log) => (
                    <tr key={log.id}>
                      <td className="py-3 px-4 font-semibold text-slate-900">
                        {log.fullName}{' '}
                        <span className="text-slate-400 font-normal">(@{log.username})</span>
                      </td>
                      <td className="py-3 px-4">{formatDateOnly(log.loginTime)}</td>
                      <td className="py-3 px-4 text-emerald-700 font-medium">
                        {formatTimeOnly(log.loginTime)}
                      </td>
                      <td className="py-3 px-4">
                        {log.logoutTime ? (
                          <span className="text-red-600 font-medium">
                            {formatTimeOnly(log.logoutTime)}
                          </span>
                        ) : (
                          <span className="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 font-semibold text-[11px]">
                            Active
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono font-semibold">
                        {calculateDuration(log.loginTime, log.logoutTime)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}

// Settings Module (Admin edits name/username/portal name/password; Team Member views account & groups only)
function SettingsModule({
  currentUser,
  users,
  assignedGroups,
  portalSettings,
  mutate,
  showToast,
}) {
  const isAdmin = currentUser.role === 'admin';
  const [portalName, setPortalName] = useState(portalSettings.portalName);
  const [adminFullName, setAdminFullName] = useState(currentUser.fullName);
  const [adminUsername, setAdminUsername] = useState(currentUser.username);
  const [adminNewPass, setAdminNewPass] = useState('');
  const [adminConfirmPass, setAdminConfirmPass] = useState('');

  const handleSaveAdminProfile = (e) => {
    e.preventDefault();
    const cleanName = adminFullName.trim();
    const cleanUser = normalizeUsername(adminUsername);
    if (!cleanName || !cleanUser) {
      showToast('Name and username cannot be empty.', 'error');
      return;
    }
    if (users.some((u) => u.id !== currentUser.id && normalizeUsername(u.username) === cleanUser)) {
      showToast(`Username "@${cleanUser}" is already taken.`, 'error');
      return;
    }
    mutate(
      'app_update_admin_profile',
      { p_full_name: cleanName, p_username: cleanUser },
      'Admin name and username updated.'
    );
  };

  return (
    <div className="flex-1 overflow-y-auto p-4 sm:p-8">
      <div className="max-w-3xl mx-auto space-y-6">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Settings</h1>
          <p className="text-xs text-slate-500 mt-1">
            {isAdmin
              ? 'Manage Admin profile, portal name, and password.'
              : 'View account details and assigned groups.'}
          </p>
        </div>

        <div className="bg-white rounded-2xl border border-slate-200 p-5 space-y-3">
          <div className="font-bold text-slate-900 text-sm">{currentUser.fullName}</div>
          <div className="text-xs text-slate-500">
            @{currentUser.username} • {currentUser.department} •{' '}
            {isAdmin ? 'Admin' : 'Team Member'}
          </div>
          {!isAdmin && (
            <div className="pt-2 border-t border-slate-100">
              <div className="text-xs font-bold text-slate-800 mb-1.5">
                Assigned Groups ({assignedGroups.length})
              </div>
              <div className="flex flex-wrap gap-2">
                {assignedGroups.map((g) => (
                  <span
                    key={g.id}
                    className="px-2.5 py-1 rounded-lg bg-indigo-50 text-indigo-700 text-xs font-semibold"
                  >
                    {g.name}
                  </span>
                ))}
              </div>
              <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-2.5 mt-3">
                Only Admin can change or reset passwords.
              </p>
            </div>
          )}
        </div>

        {isAdmin && (
          <>
            <form
              onSubmit={handleSaveAdminProfile}
              className="bg-white rounded-2xl border border-slate-200 p-5 space-y-4"
            >
              <h3 className="text-sm font-bold text-slate-900">Edit Admin Name & Username</h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <input
                  type="text"
                  required
                  value={adminFullName}
                  onChange={(e) => setAdminFullName(e.target.value)}
                  className="px-3.5 py-2 rounded-xl border border-slate-300 text-sm"
                />
                <input
                  type="text"
                  required
                  value={adminUsername}
                  onChange={(e) => setAdminUsername(e.target.value)}
                  className="px-3.5 py-2 rounded-xl border border-slate-300 text-sm"
                />
              </div>
              <div className="flex justify-end">
                <button
                  type="submit"
                  className="px-4 py-2 rounded-xl bg-indigo-600 text-white text-xs font-semibold"
                >
                  Save Name & Username
                </button>
              </div>
            </form>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!portalName.trim()) return;
                mutate('app_set_portal_name', { p_name: portalName.trim() }, 'Portal name updated.');
              }}
              className="bg-white rounded-2xl border border-slate-200 p-5 space-y-4"
            >
              <h3 className="text-sm font-bold text-slate-900">Portal Name</h3>
              <input
                type="text"
                value={portalName}
                onChange={(e) => setPortalName(e.target.value)}
                className="w-full px-3.5 py-2 rounded-xl border border-slate-300 text-sm"
              />
              <div className="flex justify-end">
                <button
                  type="submit"
                  className="px-4 py-2 rounded-xl bg-indigo-600 text-white text-xs font-semibold"
                >
                  Save Portal Name
                </button>
              </div>
            </form>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (adminNewPass.length < 4) {
                  showToast('Password must be at least 4 characters.', 'error');
                  return;
                }
                if (adminNewPass !== adminConfirmPass) {
                  showToast('Passwords do not match.', 'error');
                  return;
                }
                const ok = await mutate(
                  'app_change_admin_password',
                  { p_password: adminNewPass },
                  'Admin password updated.'
                );
                if (!ok) return;
                setAdminNewPass('');
                setAdminConfirmPass('');
              }}
              className="bg-white rounded-2xl border border-slate-200 p-5 space-y-4"
            >
              <h3 className="text-sm font-bold text-slate-900">Change Admin Password</h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <input
                  type="password"
                  value={adminNewPass}
                  onChange={(e) => setAdminNewPass(e.target.value)}
                  placeholder="New password"
                  className="px-3.5 py-2 rounded-xl border border-slate-300 text-sm"
                />
                <input
                  type="password"
                  value={adminConfirmPass}
                  onChange={(e) => setAdminConfirmPass(e.target.value)}
                  placeholder="Confirm password"
                  className="px-3.5 py-2 rounded-xl border border-slate-300 text-sm"
                />
              </div>
              <div className="flex justify-end">
                <button
                  type="submit"
                  className="px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-semibold"
                >
                  Update Password
                </button>
              </div>
            </form>
          </>
        )}
      </div>
    </div>
  );
}

const root = ReactDOM.createRoot(document.getElementById('root'));
root.render(<App />);
