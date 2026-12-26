import { useEffect, useRef, useState } from 'react';

type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg';

interface User {
  id: string;
  email: string;
  name: string;
  city: string;
  address: string;
  diet: Diet;
  allergens: string[];
  budget: number;
}

interface ToolTrace {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  resultPreview: string;
  isError: boolean;
  durationMs: number;
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  traces: ToolTrace[];
  isError?: boolean;
}

interface CartItem {
  dishId: string;
  dishName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
  vegType: string;
  spiceLevel: number;
}

interface CartSummary {
  restaurantId: string | null;
  restaurantName: string | null;
  items: CartItem[];
  itemCount: number;
  subtotal: number;
  deliveryFee: number;
  total: number;
  etaMinutes: number | null;
  requiresHighBudgetConfirm: boolean;
}

interface OrderRecord {
  id: string;
  restaurantName: string;
  total: number;
  status: string;
  etaMinutes: number;
  createdAt: string;
}

interface SuggestionContextView {
  mealWindow: { window: string; label: string; suggestion: string };
  weather: { city: string; temperatureC: number; condition: string; suggestion: string } | null;
}

interface GroupOrderView {
  id: string;
  inviteCode: string;
  hostUserId: string;
  restaurantId: string;
  restaurantName: string;
  status: 'OPEN' | 'CLOSED';
  items: Array<{
    participantName: string;
    dishId: string;
    dishName: string;
    quantity: number;
    lineTotal: number;
  }>;
  itemCount: number;
  total: number;
}

interface SpeechRecognitionInstance {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
  start: () => void;
  stop: () => void;
}

interface SpeechRecognitionWindow extends Window {
  SpeechRecognition?: new () => SpeechRecognitionInstance;
  webkitSpeechRecognition?: new () => SpeechRecognitionInstance;
}

function isToolTrace(value: Record<string, unknown>): value is Record<string, unknown> & ToolTrace {
  return (
    typeof value.id === 'string' &&
    typeof value.tool === 'string' &&
    typeof value.resultPreview === 'string' &&
    typeof value.isError === 'boolean' &&
    typeof value.durationMs === 'number'
  );
}

const LIFECYCLE = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'];
const DIET_LABELS: Record<Diet, string> = {
  veg: 'Veg',
  jain: 'Jain',
  eggetarian: 'Eggetarian',
  nonveg: 'Non-veg'
};
const QUICK_PROMPTS = [
  {
    title: 'Spicy under ₹300',
    subtitle: 'Arrives in 30 minutes, diet-safe'
  },
  {
    title: 'Thoda spicy veg dinner bhejo',
    subtitle: 'Hinglish order matching my profile'
  },
  {
    title: 'Show my cart',
    subtitle: 'Review items, ETA, and total'
  },
  {
    title: 'Something nice',
    subtitle: 'Ask me a quick clarifying question'
  }
];

function formatErrorCopy(raw: string): string {
  if (/GEMINI_API_KEY/i.test(raw)) {
    return 'Live AI chat is not configured yet. Add GEMINI_API_KEY to your .env file and restart the server to chat with Genie.';
  }
  return raw;
}

export default function App() {
  const [token, setToken] = useState<string | null>(() => localStorage.getItem('twiggy_token'));
  const [user, setUser] = useState<User | null>(null);
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState('demo@twiggy.local');
  const [password, setPassword] = useState('twiggy123');
  const [name, setName] = useState('');
  const [city, setCity] = useState('Bengaluru');
  const [diet, setDiet] = useState<Diet>('veg');
  const [allergensInput, setAllergensInput] = useState('peanut');
  const [budget, setBudget] = useState('500');
  const [authError, setAuthError] = useState('');

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [cart, setCart] = useState<CartSummary | null>(null);
  const [orders, setOrders] = useState<OrderRecord[]>([]);
  const [preview, setPreview] = useState<{
    confirmationId: string;
    total: number;
    requiresHighBudgetConfirm: boolean;
  } | null>(null);
  const [highBudgetConfirmed, setHighBudgetConfirmed] = useState(false);
  const [sideError, setSideError] = useState('');
  const [profileError, setProfileError] = useState('');
  const [showProfile, setShowProfile] = useState(false);
  const [showRail, setShowRail] = useState(false);
  const [profileCity, setProfileCity] = useState('Bengaluru');
  const [profileDiet, setProfileDiet] = useState<Diet>('veg');
  const [profileAllergens, setProfileAllergens] = useState('');
  const [profileBudget, setProfileBudget] = useState('500');
  const [contextCue, setContextCue] = useState<SuggestionContextView | null>(null);
  const [groupOrders, setGroupOrders] = useState<GroupOrderView[]>([]);
  const [joinCode, setJoinCode] = useState('');
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const [listening, setListening] = useState(false);
  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null);
  const chatAbortRef = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  const speechWin: SpeechRecognitionWindow = window;
  const supportsVoiceInput = Boolean(speechWin.SpeechRecognition || speechWin.webkitSpeechRecognition);
  const supportsVoiceOutput = typeof window !== 'undefined' && 'speechSynthesis' in window;

  const authHeaders = (t = token): Record<string, string> =>
    t
      ? { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }
      : { 'Content-Type': 'application/json' };

  const syncProfileForm = (u: User) => {
    setProfileCity(u.city);
    setProfileDiet(u.diet);
    setProfileAllergens(u.allergens.join(', '));
    setProfileBudget(String(u.budget));
  };

  const refreshCartAndOrders = async (t = token) => {
    if (!t) return;
    try {
      const [cRes, oRes, gRes] = await Promise.all([
        fetch('/api/cart', { headers: authHeaders(t) }),
        fetch('/api/orders', { headers: authHeaders(t) }),
        fetch('/api/group-orders', { headers: authHeaders(t) })
      ]);
      if (!cRes.ok || !oRes.ok || !gRes.ok) {
        setSideError('Failed to refresh cart or orders.');
      }
      let hasActivity = false;
      if (cRes.ok) {
        const nextCart = (await cRes.json()) as CartSummary;
        setCart(nextCart);
        if (nextCart.itemCount > 0) hasActivity = true;
      }
      if (oRes.ok) {
        const oData = (await oRes.json()) as { orders?: OrderRecord[] };
        const nextOrders = oData.orders ?? [];
        setOrders(nextOrders);
        if (nextOrders.length > 0) hasActivity = true;
      }
      if (gRes.ok) {
        const gData = (await gRes.json()) as { groupOrders?: GroupOrderView[] };
        const nextGroups = gData.groupOrders ?? [];
        setGroupOrders(nextGroups);
        if (nextGroups.length > 0) hasActivity = true;
      }
      if (hasActivity) setShowRail(true);
    } catch {
      setSideError('Network error while refreshing cart or orders.');
    }
  };

  const loadWorkspace = async (t: string) => {
    try {
      const pRes = await fetch('/api/profile', { headers: authHeaders(t) });
      if (!pRes.ok) {
        localStorage.removeItem('twiggy_token');
        setToken(null);
        setUser(null);
        return;
      }
      const [cRes, oRes, hRes, ctxRes, gRes] = await Promise.all([
        fetch('/api/cart', { headers: authHeaders(t) }),
        fetch('/api/orders', { headers: authHeaders(t) }),
        fetch('/api/chat/history', { headers: authHeaders(t) }),
        fetch('/api/suggestions/context', { headers: authHeaders(t) }),
        fetch('/api/group-orders', { headers: authHeaders(t) })
      ]);
      const pData = (await pRes.json()) as { user: User };
      setUser(pData.user);
      syncProfileForm(pData.user);
      const nextCart = (await cRes.json()) as CartSummary;
      setCart(nextCart);
      const oData = (await oRes.json()) as { orders?: OrderRecord[] };
      const nextOrders = oData.orders ?? [];
      setOrders(nextOrders);
      const hData = (await hRes.json()) as { messages?: ChatMessage[] };
      setMessages(hData.messages ?? []);
      if (ctxRes.ok) {
        setContextCue((await ctxRes.json()) as SuggestionContextView);
      }
      let nextGroups: GroupOrderView[] = [];
      if (gRes.ok) {
        const gData = (await gRes.json()) as { groupOrders?: GroupOrderView[] };
        nextGroups = gData.groupOrders ?? [];
        setGroupOrders(nextGroups);
      }
      const urlGroup = new URLSearchParams(window.location.search).get('group');
      if (urlGroup) {
        setJoinCode(urlGroup);
        setShowRail(true);
      } else {
        setShowRail(nextCart.itemCount > 0 || nextOrders.length > 0 || nextGroups.length > 0);
      }
    } catch {
      setSideError('Failed to reach backend server.');
    }
  };

  useEffect(() => {
    if (token) void loadWorkspace(token);
  }, [token]);

  useEffect(() => {
    if (messages.length > 0) {
      endRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages, streaming]);

  useEffect(() => {
    if (!showProfile) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowProfile(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showProfile]);

  const activeOrderId = orders.find(
    (o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED'
  )?.id;

  useEffect(() => {
    if (!token || !activeOrderId) return;
    const es = new EventSource(
      `/api/orders/${encodeURIComponent(activeOrderId)}/stream?token=${encodeURIComponent(token)}`
    );
    es.onmessage = (ev) => {
      const updated = JSON.parse(ev.data) as OrderRecord;
      setOrders((prev) => prev.map((o) => (o.id === updated.id ? updated : o)));
    };
    es.onerror = () => es.close();
    return () => es.close();
  }, [token, activeOrderId]);

  const submitAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    try {
      const url = authMode === 'login' ? '/api/auth/login' : '/api/auth/signup';
      const body =
        authMode === 'login'
          ? { email, password }
          : {
              email,
              password,
              name: name || 'Twiggy Foodie',
              city,
              diet,
              allergens: allergensInput
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
              budget: Number(budget) || 500
            };
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const data = (await res.json()) as { token?: string; user?: User; error?: string };
      if (!res.ok || !data.token || !data.user) {
        setAuthError(data.error || 'Authentication failed.');
        return;
      }
      localStorage.setItem('twiggy_token', data.token);
      setToken(data.token);
      setUser(data.user);
      syncProfileForm(data.user);
    } catch {
      setAuthError('Network error while signing in.');
    }
  };

  const logout = async () => {
    if (token) {
      await fetch('/api/auth/logout', { method: 'POST', headers: authHeaders() }).catch(
        () => undefined
      );
    }
    localStorage.removeItem('twiggy_token');
    setToken(null);
    setUser(null);
    setMessages([]);
    setCart(null);
    setOrders([]);
    setPreview(null);
    setShowRail(false);
    setShowProfile(false);
    setSideError('');
  };

  const sendMessage = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || streaming || !token) return;
    setSideError('');
    setInput('');
    setStreaming(true);

    const userMsg: ChatMessage = {
      id: `local_u_${Date.now()}`,
      role: 'user',
      content: trimmed,
      traces: []
    };
    const assistantId = `local_a_${Date.now()}`;
    const assistantMsg: ChatMessage = {
      id: assistantId,
      role: 'assistant',
      content: '',
      traces: []
    };
    setMessages((prev) => [...prev, userMsg, assistantMsg]);

    const controller = new AbortController();
    chatAbortRef.current = controller;
    let receivedPartial = false;

    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ message: trimmed }),
        signal: controller.signal
      });

      if (!res.ok || !res.body) {
        const errData = (await res.json().catch(() => ({}))) as { error?: string };
        const friendly = formatErrorCopy(errData.error || `Chat request failed (${res.status}).`);
        setMessages((prev) =>
          prev.map((m) => (m.id === assistantId ? { ...m, content: friendly, isError: true } : m))
        );
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split('\n\n');
        buffer = blocks.pop() ?? '';

        for (const block of blocks) {
          const eventLine = block.split('\n').find((l) => l.startsWith('event: '));
          const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
          if (!eventLine || !dataLine) continue;
          const eventName = eventLine.slice(7).trim();
          let payload: Record<string, unknown>;
          try {
            const parsed = JSON.parse(dataLine.slice(6)) as unknown;
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
            payload = parsed as Record<string, unknown>;
          } catch {
            continue;
          }

          if (eventName === 'trace' && isToolTrace(payload)) {
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, traces: [...m.traces, payload] } : m))
            );
          } else if (eventName === 'token') {
            const delta = String(payload.text ?? '');
            if (delta) receivedPartial = true;
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, content: m.content + delta } : m))
            );
          } else if (eventName === 'error') {
            const msg = formatErrorCopy(String(payload.message ?? 'Agent error.'));
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, content: msg, isError: true } : m))
            );
          }
        }
      }
      await refreshCartAndOrders();
    } catch (err) {
      const aborted = err instanceof DOMException && err.name === 'AbortError';
      if (!receivedPartial) {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantId
              ? {
                  ...m,
                  content: aborted ? 'Stopped.' : 'Failed to stream response from Genie.',
                  isError: !aborted
                }
              : m
          )
        );
      }
    } finally {
      chatAbortRef.current = null;
      setStreaming(false);
    }
  };

  const stopStreaming = () => {
    chatAbortRef.current?.abort();
  };

  const updateCartItem = async (dishId: string, nextQty: number) => {
    setSideError('');
    setPreview(null);
    setHighBudgetConfirmed(false);
    const res = await fetch('/api/cart/items', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ dishId, quantity: Math.max(0, nextQty), setAbsolute: true })
    });
    const data = (await res.json()) as CartSummary & { error?: string };
    if (!res.ok) {
      setSideError(data.error || 'Could not update cart.');
      return;
    }
    setCart(data);
  };

  const requestPreview = async () => {
    setSideError('');
    setHighBudgetConfirmed(false);
    const res = await fetch('/api/cart/preview', { method: 'POST', headers: authHeaders() });
    const data = (await res.json()) as {
      confirmationId?: string;
      total?: number;
      requiresHighBudgetConfirm?: boolean;
      error?: string;
    };
    if (!res.ok || !data.confirmationId) {
      setSideError(data.error || 'Could not preview order.');
      return;
    }
    setPreview({
      confirmationId: data.confirmationId,
      total: data.total ?? 0,
      requiresHighBudgetConfirm: data.requiresHighBudgetConfirm === true
    });
  };

  const confirmPlaceOrder = async () => {
    if (!preview) return;
    setSideError('');
    const res = await fetch('/api/orders', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        confirmationId: preview.confirmationId,
        confirmHighBudget: highBudgetConfirmed
      })
    });
    const data = (await res.json()) as OrderRecord & { error?: string };
    if (!res.ok) {
      setSideError(data.error || 'Order placement blocked.');
      return;
    }
    setPreview(null);
    setHighBudgetConfirmed(false);
    await refreshCartAndOrders();
  };

  const cancelOrderById = async (orderId: string) => {
    setSideError('');
    const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}/cancel`, {
      method: 'POST',
      headers: authHeaders()
    });
    const data = (await res.json()) as OrderRecord & { error?: string };
    if (!res.ok) {
      setSideError(data.error || 'Could not cancel order.');
      return;
    }
    await refreshCartAndOrders();
  };

  const saveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setSideError('');
    setProfileError('');
    try {
      const res = await fetch('/api/profile', {
        method: 'PATCH',
        headers: authHeaders(),
        body: JSON.stringify({
          city: profileCity,
          diet: profileDiet,
          allergens: profileAllergens
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          budget: Number(profileBudget) || 500
        })
      });
      const data = (await res.json()) as { user?: User; error?: string };
      if (!res.ok || !data.user) {
        setProfileError(data.error || 'Could not save profile.');
        return;
      }
      setUser(data.user);
      setPreview(null);
      setShowProfile(false);
    } catch {
      setProfileError('Could not reach server to save profile.');
    }
  };

  const clearConversation = async () => {
    if (!token) return;
    await fetch('/api/chat/history', { method: 'DELETE', headers: authHeaders() }).catch(
      () => undefined
    );
    setMessages([]);
  };

  const toggleVoiceInput = () => {
    if (listening && recognitionRef.current) {
      recognitionRef.current.stop();
      setListening(false);
      return;
    }
    const Ctor = speechWin.SpeechRecognition ?? speechWin.webkitSpeechRecognition;
    if (!Ctor) return;
    const rec = new Ctor();
    rec.lang = 'en-IN';
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    rec.onresult = (event) => {
      const transcript = event.results[0]?.[0]?.transcript ?? '';
      if (transcript.trim()) setInput((prev) => (prev ? `${prev} ${transcript}` : transcript));
    };
    rec.onerror = () => setListening(false);
    rec.onend = () => setListening(false);
    recognitionRef.current = rec;
    setListening(true);
    rec.start();
  };

  const speakText = (text: string) => {
    if (!supportsVoiceOutput) return;
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'en-IN';
    window.speechSynthesis.speak(utter);
  };

  const startGroupOrder = async () => {
    if (!cart?.restaurantId) {
      setSideError('Add at least one dish to start a group order from that restaurant.');
      return;
    }
    setSideError('');
    const res = await fetch('/api/group-orders', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ restaurantId: cart.restaurantId })
    });
    const data = (await res.json()) as GroupOrderView & { error?: string };
    if (!res.ok) {
      setSideError(data.error || 'Could not start group order.');
      return;
    }
    await refreshCartAndOrders();
  };

  const joinGroupOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = joinCode.trim();
    if (!code) return;
    setSideError('');
    const res = await fetch(`/api/group-orders/${encodeURIComponent(code)}`, {
      headers: authHeaders()
    });
    const data = (await res.json()) as GroupOrderView & { error?: string };
    if (!res.ok) {
      setSideError(data.error || 'Group order not found.');
      return;
    }
    setGroupOrders((prev) => (prev.some((g) => g.inviteCode === data.inviteCode) ? prev : [data, ...prev]));
    setJoinCode('');
  };

  const closeGroupOrderByHost = async (inviteCode: string) => {
    setSideError('');
    try {
      const res = await fetch(`/api/group-orders/${encodeURIComponent(inviteCode)}/close`, {
        method: 'POST',
        headers: authHeaders()
      });
      const data = (await res.json()) as GroupOrderView & { error?: string };
      if (!res.ok) {
        setSideError(data.error || 'Could not close group order.');
        return;
      }
      await refreshCartAndOrders();
    } catch {
      setSideError('Network error while closing group order.');
    }
  };

  const copyInviteLink = async (inviteCode: string) => {
    const link = `${window.location.origin}/?group=${encodeURIComponent(inviteCode)}`;
    await navigator.clipboard.writeText(link).catch(() => undefined);
    setCopiedCode(inviteCode);
    setTimeout(() => setCopiedCode(null), 1800);
  };

  if (!token || !user) {
    return (
      <div className="min-h-screen bg-[#050507] flex items-center justify-center p-4">
        <form
          onSubmit={submitAuth}
          className="w-full max-w-md bg-[#0d0d11] border border-zinc-800/80 rounded-2xl p-8"
        >
          <h1 className="text-2xl font-extrabold tracking-tighter mb-2">
            <span className="text-zinc-100">twiggy</span>
            <span className="text-emerald-400 ml-1">genie</span>
          </h1>
          <p className="text-sm text-zinc-400 mb-6">
            Order food safely over MCP with code-enforced guardrails.
          </p>

          {authError && (
            <div className="mb-4 rounded-xl border border-red-500/40 bg-red-950/30 px-3 py-2 text-sm text-red-200">
              {authError}
            </div>
          )}

          <div className="space-y-4">
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-zinc-400">Email</label>
              <input
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                type="email"
                required
                className="w-full h-10 rounded-xl border border-zinc-800 bg-[#050507] px-3 text-sm text-zinc-100 placeholder-zinc-500 focus:border-emerald-500/70 focus:outline-none focus:ring-2 focus:ring-emerald-500/20"
              />
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-zinc-400">Password</label>
              <input
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                type="password"
                required
                className="w-full h-10 rounded-xl border border-zinc-800 bg-[#050507] px-3 text-sm text-zinc-100 placeholder-zinc-500 focus:border-emerald-500/70 focus:outline-none focus:ring-2 focus:ring-emerald-500/20"
              />
            </div>

            {authMode === 'signup' && (
              <>
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-zinc-400">Name</label>
                  <input
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Your name"
                    className="w-full h-10 rounded-xl border border-zinc-800 bg-[#050507] px-3 text-sm text-zinc-100 placeholder-zinc-500 focus:border-emerald-500/70 focus:outline-none"
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <label className="block text-xs font-medium text-zinc-400">City</label>
                    <select
                      value={city}
                      onChange={(e) => setCity(e.target.value)}
                      className="w-full h-10 rounded-xl border border-zinc-800 bg-[#050507] px-3 text-sm text-zinc-100 focus:border-emerald-500/70 focus:outline-none"
                    >
                      {CITIES.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1.5">
                    <label className="block text-xs font-medium text-zinc-400">Diet</label>
                    <select
                      value={diet}
                      onChange={(e) => setDiet(e.target.value as Diet)}
                      className="w-full h-10 rounded-xl border border-zinc-800 bg-[#050507] px-3 text-sm text-zinc-100 focus:border-emerald-500/70 focus:outline-none"
                    >
                      {(Object.keys(DIET_LABELS) as Diet[]).map((d) => (
                        <option key={d} value={d}>
                          {DIET_LABELS[d]}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <label className="block text-xs font-medium text-zinc-400">
                      Allergens (comma-separated)
                    </label>
                    <input
                      value={allergensInput}
                      onChange={(e) => setAllergensInput(e.target.value)}
                      placeholder="peanut, dairy"
                      className="w-full h-10 rounded-xl border border-zinc-800 bg-[#050507] px-3 text-sm text-zinc-100 placeholder-zinc-500 focus:border-emerald-500/70 focus:outline-none"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="block text-xs font-medium text-zinc-400">
                      Default budget (₹)
                    </label>
                    <input
                      value={budget}
                      onChange={(e) => setBudget(e.target.value)}
                      type="number"
                      min="1"
                      className="w-full h-10 rounded-xl border border-zinc-800 bg-[#050507] px-3 text-sm text-zinc-100 tabular-nums focus:border-emerald-500/70 focus:outline-none"
                    />
                  </div>
                </div>
              </>
            )}
          </div>

          <div className="mt-6 flex flex-col sm:flex-row gap-2">
            <button
              type="submit"
              className="h-10 flex-1 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-sm transition-colors cursor-pointer"
            >
              {authMode === 'login' ? 'Log in' : 'Create account'}
            </button>
            <button
              type="button"
              onClick={() => setAuthMode((m) => (m === 'login' ? 'signup' : 'login'))}
              className="h-10 px-4 rounded-xl border border-zinc-800 bg-[#141419] hover:border-zinc-700 text-zinc-200 font-medium text-sm transition-colors cursor-pointer"
            >
              {authMode === 'login' ? 'Sign up' : 'Back to login'}
            </button>
          </div>

          <p className="mt-5 text-xs text-zinc-500">
            Demo account: <span className="font-mono text-zinc-300">demo@twiggy.local</span> /{' '}
            <span className="font-mono text-zinc-300">twiggy123</span>
          </p>
        </form>
      </div>
    );
  }

  return (
    <div className="min-h-screen lg:h-screen flex flex-col bg-[#050507] text-zinc-100">
      <header className="shrink-0 h-14 border-b border-zinc-800/60 bg-[#050507]/95 backdrop-blur px-4 sm:px-6 flex items-center justify-between gap-3">
        <span className="text-lg font-extrabold tracking-tighter whitespace-nowrap select-none">
          <span className="text-zinc-100">twiggy</span>
          <span className="text-emerald-400 ml-1">genie</span>
        </span>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setShowProfile(true)}
            className="h-10 px-3 rounded-lg text-xs font-medium text-zinc-300 hover:bg-zinc-900 transition-colors cursor-pointer"
          >
            Profile
          </button>
          <button
            type="button"
            onClick={() => setShowRail((v) => !v)}
            className={`h-10 px-3 rounded-lg text-xs font-medium transition-colors cursor-pointer tabular-nums ${
              showRail
                ? 'bg-zinc-900 text-zinc-100'
                : 'text-zinc-300 hover:bg-zinc-900'
            }`}
          >
            Cart ({cart?.itemCount ?? 0})
          </button>
          <button
            type="button"
            onClick={() => void logout()}
            className="h-10 px-3 rounded-lg text-xs font-medium text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900 transition-colors cursor-pointer"
          >
            Log out
          </button>
        </div>
      </header>

      <div className="flex-1 min-h-0 flex flex-col lg:flex-row">
        <main className="flex-1 min-w-0 min-h-0 flex flex-col">
          <div className="flex-1 lg:overflow-y-auto px-4 py-6">
            {messages.length === 0 ? (
              <div className="max-w-[720px] mx-auto min-h-[340px] lg:min-h-full flex flex-col items-center justify-center text-center py-8">
                <h2 className="text-3xl sm:text-4xl font-semibold tracking-tight text-zinc-100">
                  What would you like to eat?
                </h2>
                <p className="mt-3 text-xs text-zinc-500">
                  {user.city} · {DIET_LABELS[user.diet]} ·{' '}
                  <span className="tabular-nums">₹{user.budget}</span>
                  {user.allergens.length > 0 && (
                    <>
                      {' '}
                      · <span className="text-red-400/90">No {user.allergens.join(', ')}</span>
                    </>
                  )}
                  {contextCue && (
                    <>
                      {' '}
                      · {contextCue.mealWindow.label}
                      {contextCue.weather
                        ? ` (${contextCue.weather.temperatureC}°C ${contextCue.weather.condition})`
                        : ''}
                    </>
                  )}
                </p>
                <div className="mt-8 w-full grid grid-cols-1 sm:grid-cols-2 gap-3 text-left">
                  {QUICK_PROMPTS.map((item) => (
                    <button
                      key={item.title}
                      type="button"
                      disabled={streaming}
                      onClick={() => void sendMessage(item.title)}
                      className="h-full rounded-2xl border border-zinc-800/80 bg-[#0d0d11] hover:bg-[#111116] hover:border-zinc-700 p-4 transition-colors text-left cursor-pointer disabled:opacity-50"
                    >
                      <div className="text-sm font-medium text-zinc-100">{item.title}</div>
                      <div className="mt-1 text-xs text-zinc-500">{item.subtitle}</div>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="max-w-[720px] mx-auto space-y-6 pb-4">
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => void clearConversation()}
                    disabled={streaming}
                    className="h-8 px-2.5 rounded-lg text-xs text-zinc-500 hover:text-zinc-300 hover:bg-zinc-900 transition-colors cursor-pointer"
                  >
                    New chat
                  </button>
                </div>

                {messages.map((m) =>
                  m.role === 'user' ? (
                    <div key={m.id} className="flex justify-end">
                      <div className="max-w-[85%] rounded-3xl bg-zinc-800/90 px-4 py-2.5 text-sm leading-relaxed text-zinc-100 whitespace-pre-wrap">
                        {m.content}
                      </div>
                    </div>
                  ) : (
                    <div key={m.id} className="flex items-start gap-3">
                      <div className="mt-0.5 h-7 w-7 shrink-0 rounded-full bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-[11px] font-extrabold text-emerald-400 select-none">
                        G
                      </div>
                      <div className="min-w-0 flex-1 space-y-2">
                        {m.isError ? (
                          <div className="rounded-2xl border border-red-500/35 bg-red-950/25 px-4 py-3 text-sm leading-relaxed text-red-200">
                            <div className="text-xs font-semibold text-red-300 mb-1">
                              Assistant unavailable
                            </div>
                            {m.content}
                          </div>
                        ) : (
                          <div className="space-y-1">
                            <div className="text-sm leading-7 text-zinc-200 whitespace-pre-wrap">
                              {m.content || (streaming ? 'Thinking...' : '')}
                            </div>
                            {supportsVoiceOutput && m.content && (
                              <button
                                type="button"
                                onClick={() => speakText(m.content)}
                                className="text-[11px] text-zinc-500 hover:text-zinc-300 cursor-pointer"
                              >
                                Listen
                              </button>
                            )}
                          </div>
                        )}

                        {m.traces.length > 0 && (
                          <div className="space-y-1.5 pt-1">
                            {m.traces.map((t) => (
                              <details
                                key={t.id}
                                className={`rounded-xl border px-3 py-2 font-mono text-[11px] ${
                                  t.isError
                                    ? 'border-red-500/40 bg-red-950/20 text-red-200'
                                    : 'border-zinc-800 bg-[#0d0d11] text-zinc-400'
                                }`}
                              >
                                <summary className="cursor-pointer flex items-center justify-between gap-2 text-zinc-200">
                                  <span>
                                    {t.tool}{' '}
                                    <span className="text-zinc-500 tabular-nums">
                                      ({t.durationMs}ms)
                                    </span>
                                  </span>
                                  {t.isError && (
                                    <span className="rounded px-1.5 py-0.5 text-[10px] font-bold bg-red-500/20 text-red-300">
                                      BLOCKED
                                    </span>
                                  )}
                                </summary>
                                <pre className="mt-2 whitespace-pre-wrap break-words text-zinc-400">
                                  args: {JSON.stringify(t.args)}
                                  {'\n'}
                                  result: {t.resultPreview}
                                </pre>
                              </details>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  )
                )}
                <div ref={endRef} />
              </div>
            )}
          </div>

          <div className="shrink-0 px-4 pt-2 pb-4 bg-[#050507]">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void sendMessage(input);
              }}
              className="max-w-[720px] mx-auto flex items-center gap-2 rounded-3xl border border-zinc-800 bg-[#111116] pl-5 pr-2 py-1.5 focus-within:border-zinc-700 transition-colors"
            >
              <input
                value={input}
                onChange={(e) => setInput(e.target.value)}
                disabled={streaming}
                placeholder="Ask Genie what to order..."
                className="min-w-0 flex-1 h-10 bg-transparent text-sm text-zinc-100 placeholder-zinc-500 focus:outline-none disabled:opacity-50"
              />
              {supportsVoiceInput && (
                <button
                  type="button"
                  onClick={toggleVoiceInput}
                  disabled={streaming}
                  aria-label={listening ? 'Stop voice input' : 'Start voice input'}
                  className={`h-9 w-9 shrink-0 rounded-full flex items-center justify-center transition-colors cursor-pointer ${
                    listening
                      ? 'bg-red-500/20 text-red-300 border border-red-500/50'
                      : 'text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800'
                  }`}
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="h-4 w-4"
                    aria-hidden="true"
                  >
                    <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                    <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                    <line x1="12" x2="12" y1="19" y2="22" />
                  </svg>
                </button>
              )}
              {streaming ? (
                <button
                  type="button"
                  onClick={stopStreaming}
                  aria-label="Stop response"
                  className="h-9 w-9 shrink-0 rounded-full bg-zinc-800 hover:bg-zinc-700 text-zinc-100 flex items-center justify-center transition-colors cursor-pointer"
                >
                  <span className="h-2.5 w-2.5 rounded-sm bg-zinc-100" aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={!input.trim()}
                  aria-label="Send message"
                  className="h-9 w-9 shrink-0 rounded-full bg-emerald-500 hover:bg-emerald-400 disabled:bg-zinc-800 disabled:text-zinc-500 text-zinc-950 flex items-center justify-center transition-colors cursor-pointer disabled:cursor-not-allowed"
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="h-4 w-4"
                    aria-hidden="true"
                  >
                    <path d="M12 19V5" />
                    <path d="m5 12 7-7 7 7" />
                  </svg>
                </button>
              )}
            </form>
            <p className="max-w-[720px] mx-auto mt-2 text-center text-[11px] text-zinc-600">
              Guardrails enforced in code before every order.
            </p>
          </div>
        </main>

        {showRail && (
          <aside className="w-full lg:w-[340px] shrink-0 border-t lg:border-t-0 lg:border-l border-zinc-800/70 bg-[#09090d] lg:overflow-y-auto">
            {sideError && (
              <div className="px-5 py-3 border-b border-red-500/30 bg-red-950/20 text-xs text-red-200">
                {sideError}
              </div>
            )}

            <section className="px-5 py-4 border-b border-zinc-800/70">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-zinc-400">
                  {user.city} · {DIET_LABELS[user.diet]} ·{' '}
                  <span className="tabular-nums">₹{user.budget}</span>
                  {user.allergens.length > 0 && (
                    <>
                      {' '}
                      · <span className="text-red-400/90">No {user.allergens.join(', ')}</span>
                    </>
                  )}
                </span>
                <button
                  type="button"
                  onClick={() => setShowProfile(true)}
                  className="text-xs text-zinc-500 hover:text-zinc-200 cursor-pointer"
                >
                  Edit
                </button>
              </div>
            </section>

            <section className="px-5 py-5 border-b border-zinc-800/70">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-sm font-semibold text-zinc-100">Cart</h3>
                <span className="text-xs text-zinc-500 tabular-nums">
                  {cart?.itemCount ?? 0} {(cart?.itemCount ?? 0) === 1 ? 'item' : 'items'}
                </span>
              </div>

              {!cart || cart.items.length === 0 ? (
                <p className="text-xs text-zinc-500 leading-relaxed">
                  Your cart is empty. Ask Genie to search restaurants and add safe dishes.
                </p>
              ) : (
                <div>
                  <div className="text-xs text-zinc-400 mb-2">
                    {cart.restaurantName} · ETA ~{cart.etaMinutes} min
                  </div>
                  <div className="divide-y divide-zinc-800/60">
                    {cart.items.map((item) => (
                      <div
                        key={item.dishId}
                        className="py-2.5 flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <div className="text-sm text-zinc-100 truncate">{item.dishName}</div>
                          <div className="text-xs text-zinc-500 tabular-nums">
                            ₹{item.unitPrice} each
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => void updateCartItem(item.dishId, item.quantity - 1)}
                            className="h-7 w-7 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-200 cursor-pointer"
                          >
                            -
                          </button>
                          <span className="w-5 text-center text-xs tabular-nums">
                            {item.quantity}
                          </span>
                          <button
                            type="button"
                            onClick={() => void updateCartItem(item.dishId, item.quantity + 1)}
                            className="h-7 w-7 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-200 cursor-pointer"
                          >
                            +
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>

                  <div className="mt-3 space-y-1.5 border-t border-zinc-800/60 pt-3 text-xs">
                    <div className="flex justify-between text-zinc-400">
                      <span>Subtotal</span>
                      <span className="tabular-nums">₹{cart.subtotal}</span>
                    </div>
                    <div className="flex justify-between text-zinc-400">
                      <span>Delivery</span>
                      <span className="tabular-nums">₹{cart.deliveryFee}</span>
                    </div>
                    <div className="flex justify-between text-sm font-semibold text-zinc-100 pt-1">
                      <span>Total</span>
                      <span className="tabular-nums text-emerald-400">₹{cart.total}</span>
                    </div>
                  </div>

                  {cart.requiresHighBudgetConfirm && (
                    <div className="mt-3 rounded-xl bg-amber-950/30 border border-amber-500/35 p-2.5 text-xs text-amber-200">
                      Order exceeds ₹2,000. Explicit double confirmation is required.
                    </div>
                  )}

                  {!preview ? (
                    <button
                      type="button"
                      onClick={() => void requestPreview()}
                      className="mt-4 w-full h-10 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-xs transition-colors cursor-pointer"
                    >
                      Preview order
                    </button>
                  ) : (
                    <div className="mt-4 space-y-2">
                      <div className="rounded-lg bg-[#050507] border border-zinc-800 px-2.5 py-2 font-mono text-[11px] text-zinc-400 break-all">
                        confirmation_id: {preview.confirmationId}
                      </div>
                      {preview.requiresHighBudgetConfirm && (
                        <label className="flex items-start gap-2 text-xs text-zinc-300">
                          <input
                            type="checkbox"
                            checked={highBudgetConfirmed}
                            onChange={(e) => setHighBudgetConfirmed(e.target.checked)}
                            className="mt-0.5 accent-emerald-500"
                          />
                          I confirm placing an order over ₹2,000
                        </label>
                      )}
                      <button
                        type="button"
                        disabled={preview.requiresHighBudgetConfirm && !highBudgetConfirmed}
                        onClick={() => void confirmPlaceOrder()}
                        className="w-full h-10 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:bg-zinc-800 disabled:text-zinc-500 text-zinc-950 font-semibold text-xs transition-colors cursor-pointer disabled:cursor-not-allowed"
                      >
                        Confirm & place order (₹{preview.total})
                      </button>
                    </div>
                  )}
                </div>
              )}
            </section>

            <section className="px-5 py-5">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-sm font-semibold text-zinc-100">Orders</h3>
                <span className="text-xs text-zinc-500 tabular-nums">{orders.length}</span>
              </div>

              {orders.length === 0 ? (
                <p className="text-xs text-zinc-500">
                  No orders yet. Placed orders stream live status updates here.
                </p>
              ) : (
                <div className="divide-y divide-zinc-800/60">
                  {orders.map((order) => {
                    const idx = LIFECYCLE.indexOf(order.status);
                    const cancelled = order.status === 'CANCELLED';
                    const canCancel = !cancelled && idx >= 0 && idx < 3;
                    return (
                      <div key={order.id} className="py-3 first:pt-0">
                        <div className="flex items-center justify-between text-sm">
                          <span className="font-medium text-zinc-100 truncate">
                            {order.restaurantName}
                          </span>
                          <span className="tabular-nums text-zinc-200">₹{order.total}</span>
                        </div>
                        <div className="mt-0.5 font-mono text-[11px] text-zinc-500">
                          {order.id} · {order.status}
                        </div>
                        <div className="mt-2 flex gap-1">
                          {LIFECYCLE.map((step, i) => (
                            <div
                              key={step}
                              title={step}
                              className={`h-1.5 flex-1 rounded-full ${
                                cancelled
                                  ? 'bg-red-500/70'
                                  : i <= idx
                                    ? 'bg-emerald-500'
                                    : 'bg-zinc-800'
                              }`}
                            />
                          ))}
                        </div>
                        {canCancel && (
                          <button
                            type="button"
                            onClick={() => void cancelOrderById(order.id)}
                            className="mt-2 text-xs text-red-400 hover:text-red-300 cursor-pointer"
                          >
                            Cancel order
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
            <section className="px-5 py-5 border-t border-zinc-800/70">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-sm font-semibold text-zinc-100">Group order</h3>
                {cart?.restaurantId && (
                  <button
                    type="button"
                    onClick={() => void startGroupOrder()}
                    className="text-xs text-emerald-400 hover:text-emerald-300 cursor-pointer"
                  >
                    Start link
                  </button>
                )}
              </div>

              <form onSubmit={(e) => void joinGroupOrder(e)} className="flex gap-2 mb-3">
                <input
                  value={joinCode}
                  onChange={(e) => setJoinCode(e.target.value)}
                  placeholder="grp_invite_code"
                  className="min-w-0 flex-1 h-9 rounded-lg border border-zinc-800 bg-[#050507] px-2.5 text-xs font-mono text-zinc-100 placeholder-zinc-600 focus:border-emerald-500/70 focus:outline-none"
                />
                <button
                  type="submit"
                  className="h-9 px-3 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-xs font-medium text-zinc-200 cursor-pointer"
                >
                  Join
                </button>
              </form>

              {groupOrders.length === 0 ? (
                <p className="text-xs text-zinc-500">
                  Add a dish to start a shared group order link or join with an invite code.
                </p>
              ) : (
                <div className="divide-y divide-zinc-800/60">
                  {groupOrders.map((g) => (
                    <div key={g.id} className="py-2.5 first:pt-0 space-y-1.5">
                      <div className="flex items-center justify-between text-xs gap-2">
                        <span className="font-medium text-zinc-100 truncate">
                          {g.restaurantName}
                        </span>
                        <span className="tabular-nums text-zinc-400 shrink-0">
                          {g.status} · {g.itemCount} {g.itemCount === 1 ? 'item' : 'items'}
                        </span>
                      </div>
                      {g.items.length > 0 && (
                        <ul className="space-y-0.5 text-[11px] text-zinc-400">
                          {g.items.map((item) => (
                            <li key={`${item.participantName}-${item.dishId}`} className="truncate">
                              {item.participantName}: {item.quantity}x {item.dishName}
                            </li>
                          ))}
                        </ul>
                      )}
                      <div className="flex items-center justify-between gap-2 text-[11px] font-mono text-zinc-500">
                        <span className="truncate">{g.inviteCode}</span>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => void copyInviteLink(g.inviteCode)}
                            className="text-emerald-400 hover:text-emerald-300 cursor-pointer"
                          >
                            {copiedCode === g.inviteCode ? 'Copied' : 'Copy link'}
                          </button>
                          {g.status === 'OPEN' && g.hostUserId === user.id && (
                            <button
                              type="button"
                              onClick={() => void closeGroupOrderByHost(g.inviteCode)}
                              className="text-red-400 hover:text-red-300 cursor-pointer"
                            >
                              Close
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </aside>
        )}
      </div>

      {showProfile && (
        <div
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setShowProfile(false)}
        >
          <form
            onSubmit={saveProfile}
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-labelledby="profile-modal-title"
            className="w-full max-w-md rounded-2xl border border-zinc-800 bg-[#0d0d11] p-6 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 id="profile-modal-title" className="text-base font-semibold text-zinc-100">
                Profile & Safety Rules
              </h3>
              <button
                type="button"
                onClick={() => {
                  setProfileError('');
                  setShowProfile(false);
                }}
                aria-label="Close profile dialog"
                className="h-8 w-8 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900 cursor-pointer"
              >
                ×
              </button>
            </div>
            {profileError && (
              <div className="rounded-xl border border-red-500/40 bg-red-950/30 px-3 py-2 text-xs text-red-200">
                {profileError}
              </div>
            )}
            <div className="space-y-1.5">
              <label className="block text-xs text-zinc-400">City</label>
              <select
                value={profileCity}
                onChange={(e) => setProfileCity(e.target.value)}
                className="w-full h-10 rounded-xl border border-zinc-800 bg-[#050507] px-3 text-sm text-zinc-100 focus:border-emerald-500/70 focus:outline-none"
              >
                {CITIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs text-zinc-400">Diet</label>
              <select
                value={profileDiet}
                onChange={(e) => setProfileDiet(e.target.value as Diet)}
                className="w-full h-10 rounded-xl border border-zinc-800 bg-[#050507] px-3 text-sm text-zinc-100 focus:border-emerald-500/70 focus:outline-none"
              >
                {(Object.keys(DIET_LABELS) as Diet[]).map((d) => (
                  <option key={d} value={d}>
                    {DIET_LABELS[d]}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs text-zinc-400">Allergens (comma-separated)</label>
              <input
                value={profileAllergens}
                onChange={(e) => setProfileAllergens(e.target.value)}
                placeholder="peanut, egg, dairy"
                className="w-full h-10 rounded-xl border border-zinc-800 bg-[#050507] px-3 text-sm text-zinc-100 placeholder-zinc-500 focus:border-emerald-500/70 focus:outline-none"
              />
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs text-zinc-400">Default budget (₹)</label>
              <input
                type="number"
                min="1"
                value={profileBudget}
                onChange={(e) => setProfileBudget(e.target.value)}
                className="w-full h-10 rounded-xl border border-zinc-800 bg-[#050507] px-3 text-sm text-zinc-100 tabular-nums focus:border-emerald-500/70 focus:outline-none"
              />
            </div>
            <div className="flex gap-2 pt-2">
              <button
                type="submit"
                className="flex-1 h-10 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-sm transition-colors cursor-pointer"
              >
                Save changes
              </button>
              <button
                type="button"
                onClick={() => setShowProfile(false)}
                className="h-10 px-4 rounded-xl border border-zinc-800 bg-[#141419] hover:border-zinc-700 text-zinc-200 text-sm font-medium transition-colors cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
