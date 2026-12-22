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

const LIFECYCLE = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'];
const QUICK_PROMPTS = [
  'Order something spicy under ₹300 that arrives in 30 minutes',
  'Suggest a light dinner',
  'Show my cart',
  'Something nice'
];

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
  const [showProfile, setShowProfile] = useState(false);
  const [profileCity, setProfileCity] = useState('Bengaluru');
  const [profileDiet, setProfileDiet] = useState<Diet>('veg');
  const [profileAllergens, setProfileAllergens] = useState('');
  const [profileBudget, setProfileBudget] = useState('500');
  const endRef = useRef<HTMLDivElement>(null);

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
    const [cRes, oRes] = await Promise.all([
      fetch('/api/cart', { headers: authHeaders(t) }),
      fetch('/api/orders', { headers: authHeaders(t) })
    ]);
    if (cRes.ok) setCart((await cRes.json()) as CartSummary);
    if (oRes.ok) {
      const oData = (await oRes.json()) as { orders?: OrderRecord[] };
      setOrders(oData.orders ?? []);
    }
  };

  const loadWorkspace = async (t: string) => {
    try {
      const [pRes, cRes, oRes, hRes] = await Promise.all([
        fetch('/api/profile', { headers: authHeaders(t) }),
        fetch('/api/cart', { headers: authHeaders(t) }),
        fetch('/api/orders', { headers: authHeaders(t) }),
        fetch('/api/chat/history', { headers: authHeaders(t) })
      ]);
      if (!pRes.ok) {
        localStorage.removeItem('twiggy_token');
        setToken(null);
        setUser(null);
        return;
      }
      const pData = (await pRes.json()) as { user: User };
      setUser(pData.user);
      syncProfileForm(pData.user);
      setCart((await cRes.json()) as CartSummary);
      const oData = (await oRes.json()) as { orders?: OrderRecord[] };
      setOrders(oData.orders ?? []);
      const hData = (await hRes.json()) as { messages?: ChatMessage[] };
      setMessages(hData.messages ?? []);
    } catch {
      setSideError('Failed to reach backend server.');
    }
  };

  useEffect(() => {
    if (token) void loadWorkspace(token);
  }, [token]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, streaming]);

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
      setAuthError('Network error.');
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

    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ message: trimmed })
      });

      if (!res.ok || !res.body) {
        const errData = (await res.json().catch(() => ({}))) as { error?: string };
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantId
              ? { ...m, content: errData.error || `Chat error (${res.status}).` }
              : m
          )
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
          const payload = JSON.parse(dataLine.slice(6)) as Record<string, unknown>;

          if (eventName === 'trace') {
            const trace = payload as unknown as ToolTrace;
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, traces: [...m.traces, trace] } : m))
            );
          } else if (eventName === 'token') {
            const delta = String(payload.text ?? '');
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, content: m.content + delta } : m))
            );
          } else if (eventName === 'error') {
            const msg = String(payload.message ?? 'Agent error.');
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, content: msg } : m))
            );
          }
        }
      }
      await refreshCartAndOrders();
    } catch {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === assistantId ? { ...m, content: 'Failed to stream response from Genie.' } : m
        )
      );
    } finally {
      setStreaming(false);
    }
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
      setSideError(data.error || 'Could not save profile.');
      return;
    }
    setUser(data.user);
    setPreview(null);
    setShowProfile(false);
  };

  if (!token || !user) {
    return (
      <div className="auth-shell">
        <form className="auth-card" onSubmit={submitAuth}>
          <div className="brand">
            <span className="brand-dot" />
            <span>Twiggy Genie</span>
          </div>
          <p className="muted">Order food safely over MCP with deterministic guardrails.</p>
          {authError && <div className="error-banner">{authError}</div>}
          <div className="field">
            <label>Email</label>
            <input value={email} onChange={(e) => setEmail(e.target.value)} type="email" required />
          </div>
          <div className="field">
            <label>Password</label>
            <input
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              type="password"
              required
            />
          </div>
          {authMode === 'signup' && (
            <>
              <div className="field">
                <label>Name</label>
                <input value={name} onChange={(e) => setName(e.target.value)} />
              </div>
              <div className="field">
                <label>City</label>
                <select value={city} onChange={(e) => setCity(e.target.value)}>
                  {CITIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>Diet</label>
                <select value={diet} onChange={(e) => setDiet(e.target.value as Diet)}>
                  <option value="veg">veg</option>
                  <option value="jain">jain</option>
                  <option value="eggetarian">eggetarian</option>
                  <option value="nonveg">nonveg</option>
                </select>
              </div>
              <div className="field">
                <label>Allergens (comma-separated)</label>
                <input
                  value={allergensInput}
                  onChange={(e) => setAllergensInput(e.target.value)}
                  placeholder="peanut, dairy"
                />
              </div>
              <div className="field">
                <label>Default Budget (₹)</label>
                <input
                  value={budget}
                  onChange={(e) => setBudget(e.target.value)}
                  type="number"
                  min="1"
                />
              </div>
            </>
          )}
          <div style={{ display: 'flex', gap: 10, marginTop: 18 }}>
            <button type="submit" className="btn btn-primary" style={{ flex: 1 }}>
              {authMode === 'login' ? 'Log in' : 'Sign up'}
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => setAuthMode((m) => (m === 'login' ? 'signup' : 'login'))}
            >
              {authMode === 'login' ? 'Create account' : 'Back to login'}
            </button>
          </div>
          <p className="muted" style={{ marginTop: 14 }}>
            Demo: <span className="mono">demo@twiggy.local</span> / <span className="mono">twiggy123</span>
          </p>
        </form>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-dot" />
          <span>Twiggy Genie</span>
          <span className="pill mono">/mcp</span>
        </div>
        <div className="profile-badges">
          <span className="pill">{user.city}</span>
          <span className="pill pill-accent">{user.diet}</span>
          {user.allergens.length > 0 && (
            <span className="pill pill-danger">No {user.allergens.join(', ')}</span>
          )}
          <button className="btn" onClick={() => setShowProfile((v) => !v)}>
            Profile
          </button>
          <button className="btn" onClick={() => void logout()}>
            Log out
          </button>
        </div>
      </header>

      <main className="main-grid">
        <section className="chat-pane">
          <div className="messages">
            {messages.length === 0 && (
              <div className="card">
                <div className="card-title">Ask Genie to order safely</div>
                <p className="muted">
                  Genie calls the same Streamable HTTP <span className="mono">/mcp</span> tools used
                  by external AI assistants. Every diet, allergen, closed-restaurant, and ₹2,000
                  rule is enforced in code.
                </p>
              </div>
            )}
            {messages.map((m) => (
              <div key={m.id} className={`msg ${m.role === 'user' ? 'msg-user' : 'msg-assistant'}`}>
                <div>{m.content || (streaming && m.role === 'assistant' ? 'Thinking...' : '')}</div>
                {m.traces.length > 0 && (
                  <div className="trace-list">
                    {m.traces.map((t) => (
                      <details
                        key={t.id}
                        className={`trace-item ${t.isError ? 'is-error' : ''}`}
                      >
                        <summary>
                          {t.tool} ({t.durationMs}ms)
                          {t.isError && <span className="trace-badge-err">[BLOCKED]</span>}
                        </summary>
                        <pre className="trace-pre">
                          args: {JSON.stringify(t.args)}
                          {'\n'}
                          result: {t.resultPreview}
                        </pre>
                      </details>
                    ))}
                  </div>
                )}
              </div>
            ))}
            <div ref={endRef} />
          </div>

          <div className="quick-chips">
            {QUICK_PROMPTS.map((prompt) => (
              <button
                key={prompt}
                className="chip"
                disabled={streaming}
                onClick={() => void sendMessage(prompt)}
              >
                {prompt}
              </button>
            ))}
          </div>

          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault();
              void sendMessage(input);
            }}
          >
            <input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              disabled={streaming}
              placeholder="e.g. Spicy veg dinner under ₹300 in 30 mins"
            />
            <button type="submit" className="btn btn-primary" disabled={streaming || !input.trim()}>
              {streaming ? 'Streaming...' : 'Send'}
            </button>
          </form>
        </section>

        <aside className="side-rail">
          {sideError && <div className="error-banner">{sideError}</div>}

          {showProfile && (
            <form className="card" onSubmit={saveProfile}>
              <div className="card-title">
                <span>Profile & Safety Rules</span>
              </div>
              <div className="field">
                <label>City</label>
                <select value={profileCity} onChange={(e) => setProfileCity(e.target.value)}>
                  {CITIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>Diet</label>
                <select value={profileDiet} onChange={(e) => setProfileDiet(e.target.value as Diet)}>
                  <option value="veg">veg</option>
                  <option value="jain">jain</option>
                  <option value="eggetarian">eggetarian</option>
                  <option value="nonveg">nonveg</option>
                </select>
              </div>
              <div className="field">
                <label>Allergens</label>
                <input
                  value={profileAllergens}
                  onChange={(e) => setProfileAllergens(e.target.value)}
                  placeholder="peanut, egg"
                />
              </div>
              <div className="field">
                <label>Budget (₹)</label>
                <input
                  type="number"
                  min="1"
                  value={profileBudget}
                  onChange={(e) => setProfileBudget(e.target.value)}
                />
              </div>
              <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
                <button type="submit" className="btn btn-primary">
                  Save
                </button>
                <button type="button" className="btn" onClick={() => setShowProfile(false)}>
                  Cancel
                </button>
              </div>
            </form>
          )}

          <div className="card">
            <div className="card-title">
              <span>Live Cart</span>
              <span className="muted">{cart?.itemCount ?? 0} items</span>
            </div>
            {!cart || cart.items.length === 0 ? (
              <p className="muted">Cart is empty.</p>
            ) : (
              <>
                <div className="muted" style={{ marginBottom: 6 }}>
                  {cart.restaurantName} · ETA ~{cart.etaMinutes} min
                </div>
                {cart.items.map((item) => (
                  <div className="cart-row" key={item.dishId}>
                    <div>
                      <div>{item.dishName}</div>
                      <div className="muted">₹{item.unitPrice} each</div>
                    </div>
                    <div className="qty-controls">
                      <button onClick={() => void updateCartItem(item.dishId, item.quantity - 1)}>
                        -
                      </button>
                      <span>{item.quantity}</span>
                      <button onClick={() => void updateCartItem(item.dishId, item.quantity + 1)}>
                        +
                      </button>
                    </div>
                  </div>
                ))}
                <div className="summary-row">
                  <span className="muted">Subtotal</span>
                  <span>₹{cart.subtotal}</span>
                </div>
                <div className="summary-row">
                  <span className="muted">Delivery</span>
                  <span>₹{cart.deliveryFee}</span>
                </div>
                <div className="summary-row summary-total">
                  <span>Total</span>
                  <span>₹{cart.total}</span>
                </div>

                {cart.requiresHighBudgetConfirm && (
                  <div className="warn-banner">
                    Order exceeds ₹2,000. Explicit double confirmation is required in code.
                  </div>
                )}

                {!preview ? (
                  <button
                    className="btn btn-primary"
                    style={{ width: '100%', marginTop: 12 }}
                    onClick={() => void requestPreview()}
                  >
                    Preview Order
                  </button>
                ) : (
                  <div style={{ marginTop: 12 }}>
                    <div className="muted mono" style={{ fontSize: 11 }}>
                      confirmation_id: {preview.confirmationId}
                    </div>
                    {preview.requiresHighBudgetConfirm && (
                      <label style={{ display: 'flex', gap: 6, marginTop: 8, fontSize: 12 }}>
                        <input
                          type="checkbox"
                          checked={highBudgetConfirmed}
                          onChange={(e) => setHighBudgetConfirmed(e.target.checked)}
                        />
                        I confirm placing an order over ₹2,000
                      </label>
                    )}
                    <button
                      className="btn btn-primary"
                      style={{ width: '100%', marginTop: 8 }}
                      disabled={preview.requiresHighBudgetConfirm && !highBudgetConfirmed}
                      onClick={() => void confirmPlaceOrder()}
                    >
                      Confirm & Place Order (₹{preview.total})
                    </button>
                  </div>
                )}
              </>
            )}
          </div>

          <div className="card">
            <div className="card-title">
              <span>Orders</span>
              <span className="muted">{orders.length}</span>
            </div>
            {orders.length === 0 ? (
              <p className="muted">No orders yet.</p>
            ) : (
              orders.map((order) => {
                const idx = LIFECYCLE.indexOf(order.status);
                const cancelled = order.status === 'CANCELLED';
                const canCancel = !cancelled && idx >= 0 && idx < 3;
                return (
                  <div key={order.id} className="order-card">
                    <div className="summary-row">
                      <strong>{order.restaurantName}</strong>
                      <span>₹{order.total}</span>
                    </div>
                    <div className="muted mono" style={{ fontSize: 11 }}>
                      {order.id} · {order.status}
                    </div>
                    <div className="lifecycle">
                      {LIFECYCLE.map((step, i) => (
                        <div
                          key={step}
                          className={`step-dot ${cancelled ? 'cancelled' : i <= idx ? 'active' : ''}`}
                          title={step}
                        />
                      ))}
                    </div>
                    {canCancel && (
                      <button
                        className="btn btn-danger"
                        style={{ padding: '4px 10px', fontSize: 12 }}
                        onClick={() => void cancelOrderById(order.id)}
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </aside>
      </main>
    </div>
  );
}
