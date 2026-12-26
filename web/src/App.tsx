import { Fragment, useEffect, useReducer, useRef, useState } from 'react';
import {
  hasOpenOverlay,
  INITIAL_OVERLAY_STATE,
  overlayReducer
} from './state/overlay.js';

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

interface SuggestedDish {
  dishId: string;
  dishName: string;
  restaurantId: string;
  restaurantName: string;
  price: number;
  vegType: 'veg' | 'egg' | 'nonveg';
  jainFriendly: boolean;
  spiceLevel: number;
  etaMinutes: number;
}

interface ChatThread {
  id: string;
  title: string;
  status: 'active' | 'archived';
  messageCount: number;
  createdAt: string;
  updatedAt: string;
}

interface ChatMessage {
  id: string;
  threadId?: string | null;
  role: 'user' | 'assistant';
  content: string;
  traces: ToolTrace[];
  suggestedDishes?: SuggestedDish[];
  createdAt?: string;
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
  items?: Array<{ dishId: string; dishName: string; quantity: number }>;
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

function isSuggestedDishArray(value: unknown): value is SuggestedDish[] {
  if (!Array.isArray(value)) return false;
  return value.every(
    (item) =>
      item &&
      typeof item === 'object' &&
      typeof (item as Record<string, unknown>).dishId === 'string' &&
      typeof (item as Record<string, unknown>).dishName === 'string' &&
      typeof (item as Record<string, unknown>).price === 'number'
  );
}

function describeToolTrace(trace: ToolTrace): string {
  const args = trace.args ?? {};
  switch (trace.tool) {
    case 'search_restaurants': {
      const bits: string[] = [];
      if (typeof args.city === 'string' && args.city) bits.push(args.city);
      if (typeof args.cuisine === 'string' && args.cuisine) bits.push(args.cuisine);
      if (typeof args.query === 'string' && args.query) bits.push(`"${args.query}"`);
      if (args.vegOnly === true) bits.push('veg');
      if (args.jainOnly === true) bits.push('Jain');
      return bits.length > 0
        ? `Searched open restaurants (${bits.join(', ')})`
        : 'Searched open restaurants near you';
    }
    case 'get_menu': {
      const rid = typeof args.restaurant_id === 'string' ? args.restaurant_id : 'restaurant';
      return `Inspected safe menu options at ${rid}`;
    }
    case 'add_to_cart': {
      const dish = typeof args.dish_id === 'string' ? args.dish_id : 'dish';
      const qty = typeof args.quantity === 'number' ? args.quantity : 1;
      return qty === 0 ? `Removed ${dish} from cart` : `Added ${qty}x ${dish} to cart`;
    }
    case 'view_cart':
      return 'Checked current cart items and total';
    case 'preview_order':
      return 'Generated order preview and single-use confirmation ID';
    case 'place_order':
      return 'Submitted confirmed order with safety lock';
    case 'track_order':
      return 'Checked live order status and ETA';
    case 'cancel_order':
      return 'Requested order cancellation';
    default:
      return `Executed ${trace.tool}`;
  }
}

function summarizeToolGroup(traces: ToolTrace[]): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const t of traces) {
    if (seen.has(t.tool)) continue;
    seen.add(t.tool);
    if (t.tool === 'search_restaurants') parts.push('Searched spots');
    else if (t.tool === 'get_menu') parts.push('checked menus');
    else if (t.tool === 'add_to_cart') parts.push('updated cart');
    else if (t.tool === 'view_cart') parts.push('reviewed cart');
    else if (t.tool === 'preview_order') parts.push('previewed order');
    else if (t.tool === 'place_order') parts.push('placed order');
    else if (t.tool === 'track_order') parts.push('tracked order');
    else if (t.tool === 'cancel_order') parts.push('cancelled order');
  }
  if (parts.length === 0) return 'Ran MCP tools';
  const joined = parts.join(', ');
  return joined.charAt(0).toUpperCase() + joined.slice(1);
}

function getStreamingStatus(traces: ToolTrace[]): string {
  const last = traces[traces.length - 1];
  if (!last || last.isError) return 'Thinking';
  switch (last.tool) {
    case 'search_restaurants':
      return 'Searching open restaurants';
    case 'get_menu':
      return 'Checking menu & allergens';
    case 'add_to_cart':
      return 'Updating your cart';
    case 'view_cart':
      return 'Reviewing your cart';
    case 'preview_order':
      return 'Checking order & safety locks';
    case 'place_order':
      return 'Placing your order';
    case 'track_order':
      return 'Checking live order status';
    case 'cancel_order':
      return 'Cancelling your order';
    default:
      return 'Putting together your picks';
  }
}

function extractRestaurantIdsFromTraces(traces: ToolTrace[]): string[] {
  const ids = new Set<string>();
  for (const t of traces) {
    if (t.tool === 'get_menu' && typeof t.args.restaurant_id === 'string' && !t.isError) {
      ids.add(t.args.restaurant_id);
    }
  }
  return Array.from(ids);
}

function canShowAddToCart(m: ChatMessage): boolean {
  if (!m.content || m.isError) return false;
  const hasDishes =
    (m.suggestedDishes !== undefined && m.suggestedDishes.length > 0) ||
    extractRestaurantIdsFromTraces(m.traces).length > 0;
  if (!hasDishes) return false;
  const finalizedOrder = m.traces.some(
    (t) => !t.isError && (t.tool === 'place_order' || t.tool === 'cancel_order')
  );
  return !finalizedOrder;
}

function pickDiverseDishes(dishes: SuggestedDish[], max = 4): SuggestedDish[] {
  const seen = new Set<string>();
  const diverse: SuggestedDish[] = [];
  const rest: SuggestedDish[] = [];
  for (const d of dishes) {
    const baseName = d.dishName.replace(/\s*\([^)]*\)\s*$/, '').trim().toLowerCase();
    const key = `${d.restaurantId}:${baseName}`;
    if (seen.has(key)) {
      rest.push(d);
      continue;
    }
    seen.add(key);
    diverse.push(d);
    if (diverse.length >= max) return diverse;
  }
  for (const d of rest) {
    diverse.push(d);
    if (diverse.length >= max) break;
  }
  return diverse;
}

function getFollowUpSuggestions(
  msg: ChatMessage,
  hasCartItems: boolean,
  hasActiveOrder: boolean
): string[] {
  const succeeded = (tool: string) => msg.traces.some((t) => t.tool === tool && !t.isError);
  const text = msg.content.toLowerCase();

  if (succeeded('place_order')) {
    return ['Track my order', 'Cancel my order', 'Order something sweet'];
  }
  if (succeeded('cancel_order')) {
    return ['Find a faster option', 'Show top rated nearby', 'Suggest comfort food'];
  }
  if (succeeded('preview_order')) {
    return ['Confirm and place order', 'Add a drink or side', 'Swap a dish'];
  }
  if (succeeded('add_to_cart') || (hasCartItems && !succeeded('place_order'))) {
    return ['Preview my order', 'Add a drink or side', 'Make it two'];
  }
  if (hasActiveOrder && succeeded('track_order')) {
    return ['Cancel my order', 'Order something sweet', 'Show fast options nearby'];
  }

  const dishes = msg.suggestedDishes ?? [];
  if (dishes.length > 0 || succeeded('get_menu')) {
    const chips: string[] = [];
    const topDish = dishes[0];
    if (topDish && topDish.dishName.length <= 28) {
      chips.push(`Add ${topDish.dishName}`);
    } else if (topDish) {
      chips.push('Add top pick to cart');
    }

    const isDessert = /dessert|sweet|cake|ice cream|gulab|brownie|halwa|kheer/.test(text);
    const isSpicy =
      /\bspicy\b|\bhot\b|\bmasala\b|\bchilli\b|\bschezwan\b|\bperi peri\b/.test(text) ||
      dishes.some((d) => d.spiceLevel >= 3);
    const maxEta = dishes.reduce((m, d) => Math.max(m, d.etaMinutes), 0);
    const minPrice = dishes.reduce((m, d) => Math.min(m, d.price), Infinity);

    if (isDessert) {
      chips.push('Something savory instead');
    } else if (isSpicy) {
      chips.push('Milder options instead');
    } else {
      chips.push('Make it spicier');
    }

    if (maxEta > 28) {
      chips.push('Faster delivery options');
    } else if (minPrice >= 180 && Number.isFinite(minPrice)) {
      chips.push('Cheaper options under ₹200');
    } else if (!isDessert) {
      chips.push('Pair with a dessert or drink');
    } else {
      chips.push('Compare top two picks');
    }

    return chips.slice(0, 3);
  }

  if (msg.traces.length === 0 && dishes.length === 0 && !hasCartItems && !hasActiveOrder) {
    return [];
  }
  return ['Spicy under ₹300', 'Fastest delivery nearby', 'Something sweet for dessert'];
}

function formatMessageTimestamp(iso?: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const timeStr = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (sameDay) return timeStr;
  const dateStr = date.toLocaleDateString([], { day: 'numeric', month: 'short' });
  return `${dateStr}, ${timeStr}`;
}

function renderInlineMarkdown(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*\n]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(
        <strong key={key++} className="font-semibold text-zinc-50">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code
          key={key++}
          className="rounded-md bg-zinc-900 border border-zinc-800 px-1.5 py-0.5 font-mono text-[12px] text-zinc-200"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(
        <em key={key++} className="italic text-zinc-200">
          {token.slice(1, -1)}
        </em>
      );
    }
    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function MarkdownMessage({ content }: { content: string }) {
  const lines = content.split('\n');
  const blocks: React.ReactNode[] = [];
  let listItems: { ordered: boolean; text: string }[] = [];
  let blockKey = 0;

  const flushList = () => {
    if (listItems.length === 0) return;
    const ordered = listItems[0].ordered;
    const items = listItems.map((item, idx) =>
      ordered ? (
        <li key={idx} className="leading-6 text-zinc-200 pl-1">
          {renderInlineMarkdown(item.text)}
        </li>
      ) : (
        <li key={idx} className="flex items-baseline gap-2.5 leading-6 text-zinc-200">
          <span aria-hidden="true" className="text-zinc-500 select-none shrink-0">
            •
          </span>
          <span className="min-w-0 flex-1">{renderInlineMarkdown(item.text)}</span>
        </li>
      )
    );
    blocks.push(
      ordered ? (
        <ol key={blockKey++} className="list-decimal list-outside pl-5 space-y-1.5 text-sm">
          {items}
        </ol>
      ) : (
        <ul key={blockKey++} className="list-none pl-0 space-y-1.5 text-sm">
          {items}
        </ul>
      )
    );
    listItems = [];
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^(-{3,}|\*{3,}|_{3,})$/.test(line)) {
      flushList();
      continue;
    }

    const bulletMatch = /^[-*•]\s+(.*)$/.exec(line);
    if (bulletMatch) {
      if (listItems.length > 0 && listItems[0].ordered) flushList();
      listItems.push({ ordered: false, text: bulletMatch[1] });
      continue;
    }

    const orderedMatch = /^\d+\.\s+(.*)$/.exec(line);
    if (orderedMatch) {
      if (listItems.length > 0 && !listItems[0].ordered) flushList();
      listItems.push({ ordered: true, text: orderedMatch[1] });
      continue;
    }

    flushList();

    const headingMatch = /^#{1,3}\s+(.*)$/.exec(line);
    if (headingMatch) {
      blocks.push(
        <h4
          key={blockKey++}
          className="text-sm font-semibold text-zinc-50 tracking-tight pt-1"
        >
          {renderInlineMarkdown(headingMatch[1])}
        </h4>
      );
      continue;
    }

    blocks.push(
      <p key={blockKey++} className="text-sm leading-6 text-zinc-200">
        {renderInlineMarkdown(line)}
      </p>
    );
  }

  flushList();

  return <div className="space-y-2.5">{blocks}</div>;
}

const LIFECYCLE = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'];
const DIET_LABELS: Record<Diet, string> = {
  veg: 'Veg',
  jain: 'Jain',
  eggetarian: 'Eggetarian',
  nonveg: 'Non-veg'
};
const QUICK_PROMPTS: Array<{
  title: string;
  icon: 'flame' | 'bolt' | 'chat' | 'warm' | 'leaf' | 'spark';
}> = [
  { title: 'Spicy under ₹300', icon: 'flame' },
  { title: 'Fastest delivery nearby', icon: 'bolt' },
  { title: 'Thoda spicy veg dinner bhejo', icon: 'chat' },
  { title: 'Warm comfort food for today', icon: 'warm' },
  { title: 'Light & healthy meal', icon: 'leaf' },
  { title: 'Something sweet for dessert', icon: 'spark' }
];

function QuickPromptIcon({ kind }: { kind: (typeof QUICK_PROMPTS)[number]['icon'] }) {
  const cls = 'h-3.5 w-3.5 text-zinc-500 group-hover:text-emerald-300 transition-colors shrink-0';
  if (kind === 'flame') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={cls} aria-hidden="true">
        <path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z" />
      </svg>
    );
  }
  if (kind === 'bolt') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={cls} aria-hidden="true">
        <path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" />
      </svg>
    );
  }
  if (kind === 'chat') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={cls} aria-hidden="true">
        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
      </svg>
    );
  }
  if (kind === 'warm') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={cls} aria-hidden="true">
        <path d="M17 8h1a4 4 0 1 1 0 8h-1" />
        <path d="M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4Z" />
        <line x1="6" x2="6" y1="2" y2="4" />
        <line x1="10" x2="10" y1="2" y2="4" />
        <line x1="14" x2="14" y1="2" y2="4" />
      </svg>
    );
  }
  if (kind === 'leaf') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={cls} aria-hidden="true">
        <path d="M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.48 19 2c1 2 2 4.18 2 8 0 5.5-4.78 10-10 10Z" />
        <path d="M2 21c0-3 1.85-5.36 5.08-6C9.5 14.52 12 13 13 12" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={cls} aria-hidden="true">
      <path d="M12 2a10 10 0 1 0 10 10 4 4 0 0 1-5-5 4 4 0 0 1-5-5" />
      <path d="M8.5 8.5v.01" />
      <path d="M16 15.5v.01" />
      <path d="M12 12v.01" />
      <path d="M11 17v.01" />
      <path d="M7 14v.01" />
    </svg>
  );
}

function formatErrorCopy(raw: string): string {
  if (/GEMINI_API_KEY/i.test(raw)) {
    return 'Live AI chat is not configured yet. Add GEMINI_API_KEY to your .env file and restart the server to chat with Genie.';
  }
  return raw;
}

function ToolGroupToggle({ traces }: { traces: ToolTrace[] }) {
  const [open, setOpen] = useState(false);
  if (traces.length === 0) return null;

  const totalMs = traces.reduce((sum, t) => sum + t.durationMs, 0);
  const errorCount = traces.filter((t) => t.isError).length;
  const summary = summarizeToolGroup(traces);

  return (
    <div className="rounded-xl border border-zinc-800/80 bg-[#0b0b10] overflow-hidden">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left hover:bg-zinc-900/60 transition-colors cursor-pointer"
      >
        <div className="min-w-0 flex items-center gap-2 text-xs">
          <span
            className={`font-medium shrink-0 tabular-nums ${
              errorCount > 0 ? 'text-amber-300' : 'text-zinc-300'
            }`}
          >
            {traces.length} {traces.length === 1 ? 'tool' : 'tools'} · {totalMs}ms
          </span>
          <span className="text-zinc-500 truncate">{summary}</span>
        </div>
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={`h-3.5 w-3.5 shrink-0 text-zinc-500 transition-transform ${
            open ? 'rotate-180' : ''
          }`}
          aria-hidden="true"
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>

      {open && (
        <div className="bg-[#07070b] py-1 space-y-0.5">
          {traces.map((trace, i) => (
            <div key={trace.id || i} className="px-3 py-2 flex items-start justify-between gap-3">
              <div className="min-w-0 space-y-0.5">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-[11px] font-medium text-zinc-200">
                    {trace.tool}
                  </span>
                  {trace.isError && (
                    <span className="rounded bg-red-500/15 border border-red-500/30 px-1.5 py-0.5 text-[10px] font-medium text-red-300">
                      blocked
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-zinc-400 leading-snug">
                  {describeToolTrace(trace)}
                </p>
              </div>
              <span className="text-[10px] font-mono text-zinc-600 tabular-nums shrink-0 pt-0.5">
                {trace.durationMs}ms
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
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
  const [allergensInput, setAllergensInput] = useState('Peanut');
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
  const [profileSaved, setProfileSaved] = useState(false);

  const [overlay, dispatchOverlay] = useReducer(overlayReducer, INITIAL_OVERLAY_STATE);
  const railOpen = overlay.drawer === 'cart';
  const leftRailOpen = overlay.drawer === 'leftRail';
  const preferencesModalOpen = overlay.modal?.kind === 'preferences';
  const groupOrderModalOpen = overlay.modal?.kind === 'groupOrder';
  const ordersModalOpen = overlay.modal?.kind === 'orders';
  const accountModalOpen = overlay.modal?.kind === 'account';
  const openPickerMsgId = overlay.modal?.kind === 'picker' ? overlay.modal.msgId : null;
  const accountMenuOpen = overlay.menu === 'account';

  const [profileTab, setProfileTab] = useState<'details' | 'diet'>('details');
  const [profileName, setProfileName] = useState('');
  const [profileAddress, setProfileAddress] = useState('');
  const [profileCity, setProfileCity] = useState('Bengaluru');
  const [profileDiet, setProfileDiet] = useState<Diet>('veg');
  const [profileAllergens, setProfileAllergens] = useState('');
  const [profileBudget, setProfileBudget] = useState('500');

  const [contextCue, setContextCue] = useState<SuggestionContextView | null>(null);
  const [groupOrders, setGroupOrders] = useState<GroupOrderView[]>([]);
  const [groupOrderError, setGroupOrderError] = useState('');
  const [joinCode, setJoinCode] = useState('');
  const [copiedCode, setCopiedCode] = useState<string | null>(null);

  const [pickerDishes, setPickerDishes] = useState<SuggestedDish[]>([]);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [selectedDishIds, setSelectedDishIds] = useState<string[]>([]);
  const [pickerStatus, setPickerStatus] = useState('');

  const [voiceMode, setVoiceMode] = useState(false);
  const [voicePhase, setVoicePhase] = useState<'idle' | 'listening' | 'thinking' | 'speaking'>('idle');
  const voiceModeRef = useRef(false);
  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null);
  const chatAbortRef = useRef<AbortController | null>(null);
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const [isNearBottom, setIsNearBottom] = useState(true);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [speakingMsgId, setSpeakingMsgId] = useState<string | null>(null);
  const [quickAddState, setQuickAddState] = useState<Record<string, 'adding' | 'added'>>({});
  const [quickAddError, setQuickAddError] = useState<{ msgId: string; text: string } | null>(null);

  const [accountModalTab, setAccountModalTab] = useState<'email' | 'password' | 'delete'>('email');
  const [accountCurrentPassword, setAccountCurrentPassword] = useState('');
  const [accountNewEmail, setAccountNewEmail] = useState('');
  const [accountNewPassword, setAccountNewPassword] = useState('');
  const [accountError, setAccountError] = useState('');
  const [accountSuccess, setAccountSuccess] = useState('');
  const [accountBusy, setAccountBusy] = useState(false);
  const accountMenuRef = useRef<HTMLDivElement>(null);

  const [threads, setThreads] = useState<ChatThread[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [threadsError, setThreadsError] = useState('');
  const [threadsBusy, setThreadsBusy] = useState(false);
  const [threadContextMenu, setThreadContextMenu] = useState<{
    thread: ChatThread;
    x: number;
    y: number;
  } | null>(null);
  const [renamingThreadId, setRenamingThreadId] = useState<string | null>(null);
  const [renamingTitle, setRenamingTitle] = useState('');
  const renameInputRef = useRef<HTMLInputElement>(null);

  const speechWin: SpeechRecognitionWindow = window;
  const supportsVoiceInput = Boolean(
    speechWin.SpeechRecognition || speechWin.webkitSpeechRecognition
  );
  const supportsVoiceOutput = typeof window !== 'undefined' && 'speechSynthesis' in window;

  const authHeaders = (t = token): Record<string, string> =>
    t
      ? { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }
      : { 'Content-Type': 'application/json' };

  const formatAllergensDisplay = (items: string[]) =>
    items
      .map((s) => (s ? s[0].toUpperCase() + s.slice(1).toLowerCase() : s))
      .join(', ');

  const syncProfileForm = (u: User) => {
    setProfileName(u.name);
    setProfileAddress(u.address);
    setProfileCity(u.city);
    setProfileDiet(u.diet);
    setProfileAllergens(formatAllergensDisplay(u.allergens));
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
      if (cRes.ok) {
        setCart((await cRes.json()) as CartSummary);
      }
      if (oRes.ok) {
        const oData = (await oRes.json()) as { orders?: OrderRecord[] };
        setOrders(oData.orders ?? []);
      }
      if (gRes.ok) {
        const gData = (await gRes.json()) as { groupOrders?: GroupOrderView[] };
        setGroupOrders(gData.groupOrders ?? []);
      }
    } catch {
      setSideError('Network error while refreshing cart or orders.');
    }
  };

  const refreshThreads = async (t = token): Promise<ChatThread[]> => {
    if (!t) return [];
    try {
      const res = await fetch('/api/chat/threads', { headers: authHeaders(t) });
      if (!res.ok) return [];
      const data = (await res.json()) as { threads?: ChatThread[] };
      const list = Array.isArray(data.threads) ? data.threads : [];
      setThreads(list);
      return list;
    } catch {
      return [];
    }
  };

  const loadThreadMessages = async (threadId: string, t = token) => {
    if (!t) return;
    try {
      const res = await fetch(`/api/chat/history?threadId=${encodeURIComponent(threadId)}`, {
        headers: authHeaders(t)
      });
      if (!res.ok) return;
      const data = (await res.json()) as { messages?: ChatMessage[] };
      setMessages(data.messages ?? []);
      dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'picker' });
    } catch {
      // Keep current messages on transient network error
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
      const [cRes, oRes, tRes, ctxRes, gRes] = await Promise.all([
        fetch('/api/cart', { headers: authHeaders(t) }),
        fetch('/api/orders', { headers: authHeaders(t) }),
        fetch('/api/chat/threads', { headers: authHeaders(t) }),
        fetch('/api/suggestions/context', { headers: authHeaders(t) }),
        fetch('/api/group-orders', { headers: authHeaders(t) })
      ]);
      const pData = (await pRes.json()) as { user: User };
      setUser(pData.user);
      syncProfileForm(pData.user);
      if (cRes.ok) {
        setCart((await cRes.json()) as CartSummary);
      }
      if (oRes.ok) {
        const oData = (await oRes.json()) as { orders?: OrderRecord[] };
        setOrders(oData.orders ?? []);
      }
      if (tRes.ok) {
        const tData = (await tRes.json()) as { threads?: ChatThread[] };
        const list = Array.isArray(tData.threads) ? tData.threads : [];
        setThreads(list);
        const preferred = list.find((item) => item.status === 'active') ?? null;
        if (preferred) {
          setActiveThreadId(preferred.id);
          await loadThreadMessages(preferred.id, t);
        } else {
          setActiveThreadId(null);
          setMessages([]);
        }
      }
      if (ctxRes.ok) {
        setContextCue((await ctxRes.json()) as SuggestionContextView);
      }
      if (gRes.ok) {
        const gData = (await gRes.json()) as { groupOrders?: GroupOrderView[] };
        setGroupOrders(gData.groupOrders ?? []);
      }
      const urlGroup = new URLSearchParams(window.location.search).get('group');
      if (urlGroup) {
        setJoinCode(urlGroup);
        dispatchOverlay({ type: 'OPEN_DRAWER', drawer: 'cart' });
      }
    } catch {
      setSideError('Failed to reach backend server.');
    }
  };

  useEffect(() => {
    if (renamingThreadId) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renamingThreadId]);

  useEffect(() => {
    if (!threadContextMenu) return;
    const close = () => setThreadContextMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('click', close);
    window.addEventListener('contextmenu', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('contextmenu', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [threadContextMenu]);

  useEffect(() => {
    if (token) void loadWorkspace(token);
  }, [token]);

  useEffect(() => {
    voiceModeRef.current = voiceMode;
  }, [voiceMode]);

  useEffect(() => {
    return () => {
      voiceModeRef.current = false;
      recognitionRef.current?.stop();
      if (supportsVoiceOutput) {
        window.speechSynthesis.cancel();
        setSpeakingMsgId(null);
      }
    };
  }, [supportsVoiceOutput]);

  useEffect(() => {
    setQuickAddError(null);
    setQuickAddState({});
    setIsNearBottom(true);
    if (!supportsVoiceOutput) return;
    window.speechSynthesis.cancel();
    setSpeakingMsgId(null);
  }, [activeThreadId, supportsVoiceOutput]);

  useEffect(() => {
    if (messages.length > 0 && isNearBottom) {
      endRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages, streaming, isNearBottom]);

  const handleChatScroll = () => {
    const el = chatScrollRef.current;
    if (!el) return;
    const hasOverflow = el.scrollHeight > el.clientHeight + 160;
    if (!hasOverflow) {
      setIsNearBottom(true);
      return;
    }
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    setIsNearBottom(distance < 120);
  };

  const jumpToLatest = () => {
    setIsNearBottom(true);
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  };

  const copyReply = async (msgId: string, text: string) => {
    await navigator.clipboard.writeText(text).catch(() => undefined);
    setCopiedMsgId(msgId);
    setTimeout(() => setCopiedMsgId((prev) => (prev === msgId ? null : prev)), 1500);
  };

  const toggleSpeakReply = (msgId: string, rawText: string) => {
    if (!supportsVoiceOutput) return;
    if (speakingMsgId === msgId) {
      window.speechSynthesis.cancel();
      setSpeakingMsgId(null);
      return;
    }
    const clean = rawText
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/[*`#>_]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 2000);
    if (!clean) return;
    window.speechSynthesis.cancel();
    if (voiceModeRef.current) setVoicePhase('idle');
    const utter = new SpeechSynthesisUtterance(clean);
    utter.lang = 'en-IN';
    utter.onend = () => setSpeakingMsgId((prev) => (prev === msgId ? null : prev));
    utter.onerror = () => setSpeakingMsgId((prev) => (prev === msgId ? null : prev));
    setSpeakingMsgId(msgId);
    window.speechSynthesis.speak(utter);
  };

  const overlayOpen = hasOpenOverlay(overlay);
  useEffect(() => {
    if (!overlayOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dispatchOverlay({ type: 'CLOSE_ALL' });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [overlayOpen]);

  useEffect(() => {
    if (!accountMenuOpen) return;
    const onClickOutside = (e: MouseEvent) => {
      if (accountMenuRef.current && !accountMenuRef.current.contains(e.target as Node)) {
        dispatchOverlay({ type: 'CLOSE_MENU', menu: 'account' });
      }
    };
    window.addEventListener('mousedown', onClickOutside);
    return () => window.removeEventListener('mousedown', onClickOutside);
  }, [accountMenuOpen]);

  const activeOrderId = orders.find(
    (o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED'
  )?.id;

  useEffect(() => {
    if (!token || !activeOrderId) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch(`/api/orders/${encodeURIComponent(activeOrderId)}/stream`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal
        });
        if (!res.ok || !res.body) return;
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
            const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
            if (!dataLine) continue;
            try {
              const updated = JSON.parse(dataLine.slice(6)) as OrderRecord;
              setOrders((prev) => prev.map((o) => (o.id === updated.id ? updated : o)));
            } catch {
              // Ignore malformed SSE frame
            }
          }
        }
      } catch {
        // Ignore aborted or disconnected stream
      }
    })();
    return () => controller.abort();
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
                .map((s) => s.trim().toLowerCase())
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

  const openAccountModal = (tab: 'email' | 'password' | 'delete' = 'email') => {
    dispatchOverlay({ type: 'CLOSE_MENU', menu: 'account' });
    setAccountModalTab(tab);
    setAccountCurrentPassword('');
    setAccountNewEmail(user?.email ?? '');
    setAccountNewPassword('');
    setAccountError('');
    setAccountSuccess('');
    dispatchOverlay({ type: 'OPEN_MODAL', modal: { kind: 'account' } });
  };

  const handleChangeEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    setAccountError('');
    setAccountSuccess('');
    setAccountBusy(true);
    try {
      const res = await fetch('/api/auth/email', {
        method: 'PATCH',
        headers: authHeaders(),
        body: JSON.stringify({
          currentPassword: accountCurrentPassword,
          newEmail: accountNewEmail
        })
      });
      const data = (await res.json()) as { user?: User; error?: string };
      if (!res.ok || !data.user) {
        setAccountError(data.error || 'Could not update email.');
        return;
      }
      setUser(data.user);
      setAccountCurrentPassword('');
      setAccountSuccess('Email updated.');
    } catch {
      setAccountError('Network error while updating email.');
    } finally {
      setAccountBusy(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setAccountError('');
    setAccountSuccess('');
    setAccountBusy(true);
    try {
      const res = await fetch('/api/auth/password', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          currentPassword: accountCurrentPassword,
          newPassword: accountNewPassword
        })
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) {
        setAccountError(data.error || 'Could not update password.');
        return;
      }
      setAccountCurrentPassword('');
      setAccountNewPassword('');
      setAccountSuccess('Password updated. Other sessions have been signed out.');
    } catch {
      setAccountError('Network error while updating password.');
    } finally {
      setAccountBusy(false);
    }
  };

  const handleDeleteAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    setAccountError('');
    setAccountSuccess('');
    setAccountBusy(true);
    try {
      const res = await fetch('/api/auth/account', {
        method: 'DELETE',
        headers: authHeaders(),
        body: JSON.stringify({ currentPassword: accountCurrentPassword })
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) {
        setAccountError(data.error || 'Could not delete account.');
        return;
      }
      dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'account' });
      dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'groupOrder' });
      dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'orders' });
      setGroupOrderError('');
      exitVoiceMode();
      localStorage.removeItem('twiggy_token');
      setToken(null);
      setUser(null);
      setMessages([]);
      setThreads([]);
      setActiveThreadId(null);
      setThreadsError('');
      setCart(null);
      setOrders([]);
      setGroupOrders([]);
      setPreview(null);
      dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'picker' });
      setSideError('');
      setProfileError('');
      setEmail('demo@twiggy.local');
      setPassword('twiggy123');
    } catch {
      setAccountError('Network error while deleting account.');
    } finally {
      setAccountBusy(false);
    }
  };

  const logout = async () => {
    dispatchOverlay({ type: 'CLOSE_ALL' });
    setGroupOrderError('');
    setThreadsError('');
    setQuickAddError(null);
    setQuickAddState({});
    exitVoiceMode();
    if (token) {
      await fetch('/api/auth/logout', { method: 'POST', headers: authHeaders() }).catch(
        () => undefined
      );
    }
    localStorage.removeItem('twiggy_token');
    setToken(null);
    setUser(null);
    setMessages([]);
    setThreads([]);
    setActiveThreadId(null);
    setCart(null);
    setOrders([]);
    setGroupOrders([]);
    setPreview(null);
    dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'picker' });
    setSideError('');
    setProfileError('');
  };

  const handleCreateThread = () => {
    if (streaming) return;
    setThreadsError('');
    setThreadContextMenu(null);
    setRenamingThreadId(null);
    setActiveThreadId(null);
    setMessages([]);
    dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'picker' });
    dispatchOverlay({ type: 'CLOSE_DRAWER', drawer: 'leftRail' });
  };

  const startRenameThread = (thread: ChatThread) => {
    setThreadContextMenu(null);
    setThreadsError('');
    setRenamingThreadId(thread.id);
    setRenamingTitle(thread.title);
  };

  const commitRenameThread = async (thread: ChatThread) => {
    const trimmed = renamingTitle.trim();
    setRenamingThreadId(null);
    if (!trimmed || trimmed === thread.title) return;
    setThreadsError('');
    setThreadsBusy(true);
    try {
      const res = await fetch(`/api/chat/threads/${encodeURIComponent(thread.id)}`, {
        method: 'PATCH',
        headers: authHeaders(),
        body: JSON.stringify({ title: trimmed })
      });
      const data = (await res.json()) as { thread?: ChatThread; error?: string };
      if (!res.ok || !data.thread) {
        setThreadsError(data.error || 'Could not rename session.');
        return;
      }
      setThreads((prev) => prev.map((item) => (item.id === thread.id ? data.thread! : item)));
    } catch {
      setThreadsError('Network error while renaming session.');
    } finally {
      setThreadsBusy(false);
    }
  };

  const handleSelectThread = async (thread: ChatThread) => {
    if (streaming) return;
    setThreadsError('');
    setActiveThreadId(thread.id);
    dispatchOverlay({ type: 'CLOSE_DRAWER', drawer: 'leftRail' });
    await loadThreadMessages(thread.id);
  };

  const handleDeleteThread = async (thread: ChatThread) => {
    if (threadsBusy) return;
    setThreadsError('');
    setThreadsBusy(true);
    try {
      const res = await fetch(`/api/chat/threads/${encodeURIComponent(thread.id)}`, {
        method: 'DELETE',
        headers: authHeaders()
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) {
        setThreadsError(data.error || 'Could not delete session.');
        return;
      }
      const nextList = threads.filter((item) => item.id !== thread.id);
      setThreads(nextList);
      if (activeThreadId === thread.id) {
        const fallback = nextList.find((item) => item.status === 'active') ?? null;
        setActiveThreadId(fallback?.id ?? null);
        if (fallback) {
          await loadThreadMessages(fallback.id);
        } else {
          setMessages([]);
        }
      }
    } catch {
      setThreadsError('Network error while deleting session.');
    } finally {
      setThreadsBusy(false);
    }
  };

  const sendMessage = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || streaming || !token) return;
    setSideError('');
    dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'picker' });
    setInput('');
    setStreaming(true);

    const nowIso = new Date().toISOString();
    const requestThreadId = activeThreadId;
    const isCreatingNewThread = requestThreadId === null;
    const tempThreadId = isCreatingNewThread ? `local_thr_${Date.now()}` : null;
    let resolvedRealThreadId: string | null = requestThreadId;

    if (tempThreadId) {
      const cleanedTitle = trimmed.replace(/\s+/g, ' ').trim();
      const previewTitle =
        cleanedTitle.length > 42 ? `${cleanedTitle.slice(0, 39).trim()}...` : cleanedTitle;
      setThreads((prev) => [
        {
          id: tempThreadId,
          title: previewTitle,
          status: 'active',
          messageCount: 1,
          createdAt: nowIso,
          updatedAt: nowIso
        },
        ...prev
      ]);
      setActiveThreadId(tempThreadId);
    }

    const userMsg: ChatMessage = {
      id: `local_u_${Date.now()}`,
      role: 'user',
      content: trimmed,
      traces: [],
      createdAt: nowIso
    };
    const assistantId = `local_a_${Date.now()}`;
    const assistantMsg: ChatMessage = {
      id: assistantId,
      role: 'assistant',
      content: '',
      traces: [],
      suggestedDishes: []
    };
    setMessages((prev) => [...prev, userMsg, assistantMsg]);

    const controller = new AbortController();
    chatAbortRef.current = controller;
    let receivedPartial = false;
    let streamedReply = '';
    if (voiceModeRef.current) setVoicePhase('thinking');

    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          message: trimmed,
          threadId: requestThreadId,
          newThread: isCreatingNewThread
        }),
        signal: controller.signal
      });

      if (!res.ok || !res.body) {
        if (tempThreadId) {
          setThreads((prev) => prev.filter((item) => item.id !== tempThreadId));
          setActiveThreadId(null);
        }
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
            if (delta) {
              receivedPartial = true;
              streamedReply += delta;
            }
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, content: m.content + delta } : m))
            );
          } else if (eventName === 'done') {
            if (typeof payload.threadId === 'string' && payload.threadId.trim()) {
              resolvedRealThreadId = payload.threadId;
              setActiveThreadId(payload.threadId);
            }
            if (isSuggestedDishArray(payload.suggestedDishes)) {
              const suggested = payload.suggestedDishes;
              setMessages((prev) =>
                prev.map((m) => (m.id === assistantId ? { ...m, suggestedDishes: suggested } : m))
              );
            }
          } else if (eventName === 'error') {
            const msg = formatErrorCopy(String(payload.message ?? 'Agent error.'));
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, content: msg, isError: true } : m))
            );
          }
        }
      }
      await Promise.all([refreshCartAndOrders(), refreshThreads()]);
    } catch (err) {
      if (tempThreadId && !resolvedRealThreadId) {
        setThreads((prev) => prev.filter((item) => item.id !== tempThreadId));
        setActiveThreadId(null);
      }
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
      const finishedAt = new Date().toISOString();
      setMessages((prev) =>
        prev.map((m) => (m.id === assistantId && !m.createdAt ? { ...m, createdAt: finishedAt } : m))
      );
      setStreaming(false);
      if (voiceModeRef.current && streamedReply.trim()) {
        speakAndResume(streamedReply);
      } else if (voiceModeRef.current) {
        startVoiceListener();
      }
    }
  };

  const stopStreaming = () => {
    chatAbortRef.current?.abort();
  };

  const openDishPicker = async (msg: ChatMessage) => {
    if (openPickerMsgId === msg.id) {
      dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'picker' });
      return;
    }
    dispatchOverlay({ type: 'OPEN_MODAL', modal: { kind: 'picker', msgId: msg.id } });
    setSelectedDishIds([]);
    setPickerStatus('');

    if (msg.suggestedDishes && msg.suggestedDishes.length > 0) {
      setPickerDishes(msg.suggestedDishes);
      setPickerLoading(false);
      return;
    }

    const restaurantIds = extractRestaurantIdsFromTraces(msg.traces);
    if (restaurantIds.length === 0) {
      setPickerDishes([]);
      setPickerLoading(false);
      return;
    }

    setPickerLoading(true);
    try {
      const loaded: SuggestedDish[] = [];
      const seen = new Set<string>();
      const lowerContent = msg.content.toLowerCase();

      for (const rId of restaurantIds.slice(0, 3)) {
        const res = await fetch(
          `/api/restaurants/${encodeURIComponent(rId)}/menu?safeForUser=true`,
          { headers: authHeaders() }
        );
        if (!res.ok) continue;
        const data = (await res.json()) as {
          restaurant?: { id?: string; name?: string; isOpen?: boolean };
          dishes?: Array<{
            id: string;
            name: string;
            price: number;
            vegType: 'veg' | 'egg' | 'nonveg';
            jainFriendly: boolean;
            spiceLevel: number;
            etaMinutes: number;
          }>;
        };
        if (!data.restaurant?.isOpen || !Array.isArray(data.dishes)) continue;
        for (const d of data.dishes) {
          if (seen.has(d.id)) continue;
          seen.add(d.id);
          loaded.push({
            dishId: d.id,
            dishName: d.name,
            restaurantId: data.restaurant.id ?? rId,
            restaurantName: data.restaurant.name ?? rId,
            price: d.price,
            vegType: d.vegType,
            jainFriendly: d.jainFriendly,
            spiceLevel: d.spiceLevel,
            etaMinutes: d.etaMinutes
          });
        }
      }

      const mentioned = loaded.filter((d) => lowerContent.includes(d.dishName.toLowerCase()));
      const rest = loaded.filter((d) => !lowerContent.includes(d.dishName.toLowerCase()));
      setPickerDishes([...mentioned, ...rest].slice(0, 12));
    } catch {
      setPickerStatus('Could not load menu options.');
    } finally {
      setPickerLoading(false);
    }
  };

  const toggleDishSelection = (dishId: string) => {
    setSelectedDishIds((prev) =>
      prev.includes(dishId) ? prev.filter((id) => id !== dishId) : [...prev, dishId]
    );
  };

  const addSelectedDishesToCart = async (replaceCart = false) => {
    if (selectedDishIds.length === 0) return;
    setPickerStatus('');
    setSideError('');
    setPreview(null);
    setHighBudgetConfirmed(false);

    let added = 0;
    for (let i = 0; i < selectedDishIds.length; i++) {
      const dishId = selectedDishIds[i];
      try {
        const res = await fetch('/api/cart/items', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({
            dishId,
            quantity: 1,
            replaceCart: replaceCart && i === 0
          })
        });
        const data = (await res.json()) as CartSummary & { error?: string; code?: string };
        if (!res.ok) {
          if (data.code === 'DIFFERENT_RESTAURANT') {
            setPickerStatus('DIFFERENT_RESTAURANT');
            return;
          }
          setPickerStatus(data.error || 'Could not add selected dish.');
          return;
        }
        setCart(data);
        added += 1;
      } catch {
        setPickerStatus('Network error while adding to cart.');
        return;
      }
    }

    dispatchOverlay({ type: 'OPEN_DRAWER', drawer: 'cart' });
    setSelectedDishIds([]);
    setPickerStatus(`Added ${added} ${added === 1 ? 'dish' : 'dishes'} to your cart.`);
    setTimeout(() => dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'picker' }), 900);
  };

  const addQuickDishToCart = async (msgId: string, dish: SuggestedDish) => {
    const key = `${msgId}:${dish.dishId}`;
    setSideError('');
    setQuickAddError(null);
    setPreview(null);
    setHighBudgetConfirmed(false);
    setQuickAddState((prev) => ({ ...prev, [key]: 'adding' }));
    try {
      const res = await fetch('/api/cart/items', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ dishId: dish.dishId, quantity: 1 })
      });
      const data = (await res.json()) as CartSummary & { error?: string };
      if (!res.ok) {
        setQuickAddState((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
        setQuickAddError({ msgId, text: data.error || 'Could not add dish to cart.' });
        return;
      }
      setCart(data);
      setQuickAddState((prev) => ({ ...prev, [key]: 'added' }));
      setTimeout(() => {
        setQuickAddState((prev) => {
          if (prev[key] !== 'added') return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }, 1600);
    } catch {
      setQuickAddState((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      setQuickAddError({ msgId, text: 'Network error while adding dish.' });
    }
  };

  const updateCartItem = async (dishId: string, nextQty: number) => {
    setSideError('');
    setPreview(null);
    setHighBudgetConfirmed(false);
    try {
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
    } catch {
      setSideError('Network error while updating cart.');
    }
  };

  const requestPreview = async () => {
    setSideError('');
    setHighBudgetConfirmed(false);
    try {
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
    } catch {
      setSideError('Network error while previewing order.');
    }
  };

  const confirmPlaceOrder = async () => {
    if (!preview) return;
    setSideError('');
    try {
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
      await Promise.all([refreshCartAndOrders(), refreshThreads()]);
      dispatchOverlay({ type: 'CLOSE_DRAWER', drawer: 'cart' });
      dispatchOverlay({ type: 'OPEN_MODAL', modal: { kind: 'orders' } });
    } catch {
      setSideError('Network error while placing order.');
    }
  };

  const cancelOrderById = async (orderId: string) => {
    setSideError('');
    try {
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
    } catch {
      setSideError('Network error while cancelling order.');
    }
  };

  const editOrderInCart = async (order: OrderRecord) => {
    if (!order.items || order.items.length === 0) return;
    setSideError('');
    setPreview(null);
    setHighBudgetConfirmed(false);
    try {
      const cancelRes = await fetch(`/api/orders/${encodeURIComponent(order.id)}/cancel`, {
        method: 'POST',
        headers: authHeaders()
      });
      const cancelData = (await cancelRes.json()) as OrderRecord & { error?: string };
      if (!cancelRes.ok) {
        setSideError(cancelData.error || 'Could not cancel order to edit.');
        return;
      }
      for (let i = 0; i < order.items.length; i++) {
        const item = order.items[i]!;
        const addRes = await fetch('/api/cart/items', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({
            dishId: item.dishId,
            quantity: item.quantity,
            replaceCart: i === 0
          })
        });
        if (!addRes.ok) {
          const errData = (await addRes.json().catch(() => ({}))) as { error?: string };
          setSideError(errData.error || 'Order cancelled, but some items could not be restored.');
          break;
        }
      }
      await refreshCartAndOrders();
    } catch {
      setSideError('Network error while moving order back to cart.');
    }
  };

  const saveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setSideError('');
    setProfileError('');
    setProfileSaved(false);
    const trimmedName = profileName.trim();
    const trimmedAddress = profileAddress.trim();
    if (!trimmedName) {
      setProfileTab('details');
      setProfileError('Name cannot be empty.');
      return;
    }
    if (!trimmedAddress) {
      setProfileTab('details');
      setProfileError('Delivery address cannot be empty.');
      return;
    }
    try {
      const res = await fetch('/api/profile', {
        method: 'PATCH',
        headers: authHeaders(),
        body: JSON.stringify({
          name: trimmedName,
          address: trimmedAddress,
          city: profileCity,
          diet: profileDiet,
          allergens: profileAllergens
            .split(',')
            .map((s) => s.trim().toLowerCase())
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
      syncProfileForm(data.user);
      setPreview(null);
      setProfileSaved(true);
      setTimeout(() => setProfileSaved(false), 2000);
    } catch {
      setProfileError('Could not reach server to save profile.');
    }
  };

  const exitVoiceMode = () => {
    voiceModeRef.current = false;
    setVoiceMode(false);
    setVoicePhase('idle');
    recognitionRef.current?.stop();
    recognitionRef.current = null;
    if (supportsVoiceOutput) {
      window.speechSynthesis.cancel();
      setSpeakingMsgId(null);
    }
  };

  const startVoiceListener = () => {
    const Ctor = speechWin.SpeechRecognition ?? speechWin.webkitSpeechRecognition;
    if (!Ctor || !voiceModeRef.current) {
      setVoicePhase('idle');
      return;
    }
    try {
      recognitionRef.current?.stop();
    } catch {
      // Ignore stop error if already inactive
    }
    const rec = new Ctor();
    rec.lang = 'en-IN';
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    let handledTranscript = false;
    rec.onresult = (event) => {
      const transcript = event.results[0]?.[0]?.transcript?.trim() ?? '';
      if (transcript && voiceModeRef.current) {
        handledTranscript = true;
        setVoicePhase('thinking');
        void sendMessage(transcript);
      }
    };
    rec.onerror = () => {
      if (!voiceModeRef.current) setVoicePhase('idle');
      else exitVoiceMode();
    };
    rec.onend = () => {
      recognitionRef.current = null;
      if (!handledTranscript && voiceModeRef.current) {
        setVoicePhase('idle');
        setVoiceMode(false);
        voiceModeRef.current = false;
      }
    };
    recognitionRef.current = rec;
    setVoicePhase('listening');
    try {
      rec.start();
    } catch {
      exitVoiceMode();
    }
  };

  const speakAndResume = (rawText: string) => {
    if (!supportsVoiceOutput || !voiceModeRef.current) {
      if (voiceModeRef.current) startVoiceListener();
      return;
    }
    const clean = rawText
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/[*`#>_]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 700);
    if (!clean) {
      startVoiceListener();
      return;
    }
    window.speechSynthesis.cancel();
    setSpeakingMsgId(null);
    const utter = new SpeechSynthesisUtterance(clean);
    utter.lang = 'en-IN';
    utter.onend = () => {
      if (voiceModeRef.current) startVoiceListener();
      else setVoicePhase('idle');
    };
    utter.onerror = () => {
      if (voiceModeRef.current) startVoiceListener();
      else setVoicePhase('idle');
    };
    setVoicePhase('speaking');
    window.speechSynthesis.speak(utter);
  };

  const toggleVoiceMode = () => {
    if (voiceModeRef.current) {
      exitVoiceMode();
      return;
    }
    voiceModeRef.current = true;
    setVoiceMode(true);
    startVoiceListener();
  };

  const startGroupOrder = async () => {
    if (!cart?.restaurantId) {
      setGroupOrderError('Add at least one dish to start a group order from that restaurant.');
      return;
    }
    setGroupOrderError('');
    try {
      const res = await fetch('/api/group-orders', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ restaurantId: cart.restaurantId })
      });
      const data = (await res.json()) as GroupOrderView & { error?: string };
      if (!res.ok) {
        setGroupOrderError(data.error || 'Could not start group order.');
        return;
      }
      await Promise.all([refreshCartAndOrders(), refreshThreads()]);
    } catch {
      setGroupOrderError('Network error while starting group order.');
    }
  };

  const joinGroupOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = joinCode.trim();
    if (!code) return;
    setGroupOrderError('');
    try {
      const res = await fetch(`/api/group-orders/${encodeURIComponent(code)}`, {
        headers: authHeaders()
      });
      const data = (await res.json()) as GroupOrderView & { error?: string };
      if (!res.ok) {
        setGroupOrderError(data.error || 'Group order not found.');
        return;
      }
      setGroupOrders((prev) =>
        prev.some((g) => g.inviteCode === data.inviteCode) ? prev : [data, ...prev]
      );
      setJoinCode('');
    } catch {
      setGroupOrderError('Network error while joining group order.');
    }
  };

  const closeGroupOrderByHost = async (inviteCode: string) => {
    setGroupOrderError('');
    try {
      const res = await fetch(`/api/group-orders/${encodeURIComponent(inviteCode)}/close`, {
        method: 'POST',
        headers: authHeaders()
      });
      const data = (await res.json()) as GroupOrderView & { error?: string };
      if (!res.ok) {
        setGroupOrderError(data.error || 'Could not close group order.');
        return;
      }
      await Promise.all([refreshCartAndOrders(), refreshThreads()]);
    } catch {
      setGroupOrderError('Network error while closing group order.');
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
      <div className="min-h-screen bg-[#050507] bg-[radial-gradient(ellipse_60%_40%_at_50%_0%,rgba(16,185,129,0.065),transparent_70%)] flex items-center justify-center p-4 relative overflow-hidden">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 h-[380px] w-[380px] rounded-full bg-[radial-gradient(circle_at_center,rgba(16,185,129,0.085),rgba(34,197,94,0.03)_45%,transparent_72%)] blur-[90px]"
        />
        <form
          onSubmit={submitAuth}
          className="relative w-full max-w-md bg-[#0c0c11]/95 backdrop-blur border border-zinc-800/80 rounded-2xl p-8 shadow-2xl"
        >
          <h1 className="text-2xl font-extrabold tracking-tighter mb-2">
            <span className="text-zinc-100">twiggy</span>
            <span className="bg-gradient-to-r from-emerald-300 to-green-300 bg-clip-text text-transparent ml-1">
              genie
            </span>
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
                autoComplete={authMode === 'login' ? 'current-password' : 'new-password'}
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
                      placeholder="Peanut, Dairy"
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
              onClick={() => {
                setAuthError('');
                if (authMode === 'login') {
                  setAuthMode('signup');
                  setEmail('');
                  setPassword('');
                } else {
                  setAuthMode('login');
                  if (!email) setEmail('demo@twiggy.local');
                  if (!password) setPassword('twiggy123');
                }
              }}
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
    <div className="h-dvh overflow-hidden flex bg-[#050507] text-zinc-100 relative">
      {leftRailOpen && (
        <div
          aria-hidden="true"
          onClick={() => dispatchOverlay({ type: 'CLOSE_DRAWER', drawer: 'leftRail' })}
          className="xl:hidden fixed inset-0 z-30 bg-black/60 backdrop-blur-[2px]"
        />
      )}

      <aside
        aria-label="Navigation sidebar"
        className={`${
          leftRailOpen ? 'flex' : 'hidden'
        } xl:flex fixed xl:relative inset-y-0 left-0 z-40 xl:z-auto flex-col w-[min(268px,86vw)] xl:w-[260px] shrink-0 border-r border-zinc-800/70 bg-[#08080b] bg-[radial-gradient(ellipse_110%_24%_at_50%_0%,rgba(16,185,129,0.045),transparent_70%)] min-h-0 shadow-2xl xl:shadow-none`}
      >
        <div className="shrink-0 px-4 pt-5 pb-4 flex items-center justify-between gap-2">
          <span className="text-lg font-extrabold tracking-tighter whitespace-nowrap select-none">
            <span className="text-zinc-100">twiggy</span>
            <span className="bg-gradient-to-r from-emerald-300 to-green-300 bg-clip-text text-transparent ml-1">
              genie
            </span>
          </span>

          <button
            type="button"
            onClick={() => dispatchOverlay({ type: 'CLOSE_DRAWER', drawer: 'leftRail' })}
            aria-label="Hide navigation sidebar"
            className="xl:hidden h-7 w-7 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/80 flex items-center justify-center cursor-pointer"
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
              <path d="m15 18-6-6 6-6" />
            </svg>
          </button>
        </div>

        <div className="px-3.5 pb-4 shrink-0">
          <button
            type="button"
            disabled={threadsBusy || streaming}
            onClick={() => void handleCreateThread()}
            className="w-full h-10 px-3.5 rounded-xl border border-zinc-800/90 bg-[#0d0d13] hover:bg-zinc-900 hover:border-zinc-700 text-xs font-medium text-zinc-200 flex items-center gap-2 transition-colors cursor-pointer disabled:opacity-50"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="h-3.5 w-3.5 text-zinc-400 shrink-0"
              aria-hidden="true"
            >
              <path d="M12 5v14" />
              <path d="M5 12h14" />
            </svg>
            <span>New Session</span>
          </button>
        </div>

        {threadsError && (
          <div className="mx-3 mb-2 shrink-0 rounded-xl border border-red-500/30 bg-red-950/25 px-3 py-2 text-[11px] text-red-200">
            {threadsError}
          </div>
        )}

        <div className="flex-1 min-h-0 overflow-y-auto px-3.5 pb-4 space-y-4">
          <div className="space-y-1.5">
            {(() => {
              const visibleThreads = [...threads].sort((a, b) =>
                b.updatedAt.localeCompare(a.updatedAt)
              );
              if (visibleThreads.length === 0) {
                return (
                  <div className="px-3 py-4 text-center text-xs text-zinc-600">
                    No sessions yet.
                  </div>
                );
              }
              return visibleThreads.map((t) => {
                const isActive = t.id === activeThreadId;
                const isRenaming = renamingThreadId === t.id;
                return (
                  <div
                    key={t.id}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      const menuW = 152;
                      const menuH = 88;
                      const x = Math.min(e.clientX, window.innerWidth - menuW - 8);
                      const y = Math.min(e.clientY, window.innerHeight - menuH - 8);
                      setThreadContextMenu({ thread: t, x, y });
                    }}
                    className={`group rounded-xl px-3 py-2.5 flex items-center gap-2 transition-colors ${
                      isActive
                        ? 'bg-zinc-800/80 text-zinc-50'
                        : 'hover:bg-zinc-900/80 text-zinc-300'
                    }`}
                  >
                    {isRenaming ? (
                      <input
                        ref={renameInputRef}
                        value={renamingTitle}
                        onChange={(e) => setRenamingTitle(e.target.value)}
                        onBlur={() => void commitRenameThread(t)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                            e.preventDefault();
                            void commitRenameThread(t);
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            setRenamingThreadId(null);
                          }
                        }}
                        maxLength={60}
                        aria-label="Rename session"
                        className="min-w-0 flex-1 h-6 rounded-md border border-emerald-500/60 bg-[#050507] px-2 text-xs text-zinc-100 focus:outline-none"
                      />
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleSelectThread(t)}
                        title="Right-click to rename"
                        className="min-w-0 flex-1 text-left cursor-pointer"
                      >
                        <div className="text-[13px] font-normal truncate">{t.title}</div>
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={threadsBusy}
                      onClick={() => void handleDeleteThread(t)}
                      aria-label={`Delete ${t.title}`}
                      title="Delete"
                      className="h-7 w-7 rounded-lg text-zinc-500 hover:text-rose-300 hover:bg-rose-950/40 flex items-center justify-center transition-colors cursor-pointer disabled:opacity-50 shrink-0"
                    >
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.9"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className="h-3.5 w-3.5"
                        aria-hidden="true"
                      >
                        <path d="M3 6h18" />
                        <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
                        <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
                      </svg>
                    </button>
                  </div>
                );
              });
            })()}
          </div>
        </div>

        <div className="shrink-0 p-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))]">
          <div ref={accountMenuRef} className="relative">
            <button
              type="button"
              aria-expanded={accountMenuOpen}
              aria-haspopup="menu"
              onClick={() => dispatchOverlay({ type: 'TOGGLE_MENU', menu: 'account' })}
              className="w-full h-10 px-3 rounded-xl bg-[#0d0d13] hover:bg-zinc-900 border border-zinc-800/80 text-xs font-medium text-zinc-200 flex items-center justify-between gap-2 transition-colors cursor-pointer"
            >
              <span className="flex items-center gap-2 min-w-0">
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.9"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="h-3.5 w-3.5 text-zinc-400 shrink-0"
                  aria-hidden="true"
                >
                  <circle cx="12" cy="8" r="4" />
                  <path d="M20 21a8 8 0 0 0-16 0" />
                </svg>
                <span className="truncate">Account</span>
              </span>
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                className={`h-3.5 w-3.5 text-zinc-500 shrink-0 transition-transform ${
                  accountMenuOpen ? 'rotate-180' : ''
                }`}
                aria-hidden="true"
              >
                <path d="m18 15-6-6-6 6" />
              </svg>
            </button>

            {accountMenuOpen && (
              <div
                role="menu"
                className="absolute left-0 right-0 bottom-full mb-2 rounded-2xl border border-zinc-800/90 bg-[#0d0d13] shadow-2xl shadow-black/70 p-1.5 z-50 space-y-1"
              >
                <div className="px-3 py-2.5 rounded-xl bg-[#07070b]">
                  <div className="text-xs font-semibold text-zinc-100 truncate">
                    {user.name || 'Twiggy Foodie'}
                  </div>
                  <div className="mt-0.5 text-[11px] font-mono text-zinc-500 truncate">
                    {user.email}
                  </div>
                </div>

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    dispatchOverlay({ type: 'CLOSE_MENU', menu: 'account' });
                    dispatchOverlay({ type: 'CLOSE_DRAWER', drawer: 'leftRail' });
                    setProfileError('');
                    setProfileSaved(false);
                    setProfileTab('details');
                    if (user) syncProfileForm(user);
                    dispatchOverlay({ type: 'OPEN_MODAL', modal: { kind: 'preferences' } });
                  }}
                  className="w-full h-9 px-3 rounded-xl text-left text-xs text-zinc-200 hover:bg-zinc-800/70 flex items-center gap-2 transition-colors cursor-pointer"
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="h-3.5 w-3.5 text-zinc-400"
                    aria-hidden="true"
                  >
                    <circle cx="12" cy="8" r="4" />
                    <path d="M20 21a8 8 0 0 0-16 0" />
                  </svg>
                  <span>Profile</span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    dispatchOverlay({ type: 'CLOSE_MENU', menu: 'account' });
                    dispatchOverlay({ type: 'CLOSE_DRAWER', drawer: 'leftRail' });
                    dispatchOverlay({ type: 'OPEN_MODAL', modal: { kind: 'orders' } });
                  }}
                  className="w-full h-9 px-3 rounded-xl text-left text-xs text-zinc-200 hover:bg-zinc-800/70 flex items-center justify-between gap-2 transition-colors cursor-pointer"
                >
                  <span className="flex items-center gap-2">
                    <svg
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.9"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      className="h-3.5 w-3.5 text-zinc-400"
                      aria-hidden="true"
                    >
                      <path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2" />
                      <rect width="6" height="4" x="9" y="3" rx="1" />
                      <path d="M9 12h6" />
                      <path d="M9 16h4" />
                    </svg>
                    <span>Orders</span>
                  </span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    dispatchOverlay({ type: 'CLOSE_DRAWER', drawer: 'leftRail' });
                    openAccountModal('email');
                  }}
                  className="w-full h-9 px-3 rounded-xl text-left text-xs text-zinc-200 hover:bg-zinc-800/70 flex items-center gap-2 transition-colors cursor-pointer"
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="h-3.5 w-3.5 text-zinc-400"
                    aria-hidden="true"
                  >
                    <rect width="18" height="11" x="3" y="11" rx="2" />
                    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                  </svg>
                  <span>Security</span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => void logout()}
                  className="w-full h-9 px-3 rounded-xl text-left text-xs text-zinc-300 hover:bg-rose-950/35 hover:text-rose-200 flex items-center gap-2 transition-colors cursor-pointer"
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="h-3.5 w-3.5 text-zinc-400"
                    aria-hidden="true"
                  >
                    <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                    <polyline points="16 17 21 12 16 7" />
                    <line x1="21" x2="9" y1="12" y2="12" />
                  </svg>
                  <span>Log out</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </aside>

      <div className="flex-1 min-w-0 min-h-0 flex relative overflow-hidden">
        <main className="flex-1 min-w-0 min-h-0 flex flex-col relative">
          <div className="xl:hidden absolute top-4 left-4 z-10 flex items-center gap-2">
            <button
              type="button"
              onClick={() => dispatchOverlay({ type: 'TOGGLE_DRAWER', drawer: 'leftRail' })}
              aria-expanded={leftRailOpen}
              aria-label={leftRailOpen ? 'Collapse navigation sidebar' : 'Expand navigation sidebar'}
              title={leftRailOpen ? 'Hide sessions & menu' : 'Show sessions & menu'}
              className="h-10 w-10 rounded-xl border border-zinc-800/80 bg-[#0c0c11]/90 backdrop-blur hover:border-zinc-700 hover:bg-zinc-900 text-zinc-400 hover:text-zinc-100 flex items-center justify-center transition-colors cursor-pointer"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="h-4 w-4"
                aria-hidden="true"
              >
                <rect width="18" height="18" x="3" y="3" rx="2" />
                <path d="M9 3v18" />
              </svg>
            </button>
          </div>

          <div className="absolute top-4 right-4 z-10 flex items-center gap-2">
            <button
              type="button"
              onClick={() => dispatchOverlay({ type: 'TOGGLE_DRAWER', drawer: 'cart' })}
              aria-expanded={railOpen}
              aria-label={railOpen ? 'Close cart' : 'Open cart'}
              className="h-10 sm:h-9 px-3.5 rounded-full bg-gradient-to-r from-emerald-500 to-green-400 hover:from-emerald-400 hover:to-green-300 text-xs font-semibold text-zinc-950 shadow-sm shadow-emerald-500/25 flex items-center gap-1.5 transition-all cursor-pointer"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.1"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="h-3.5 w-3.5 text-zinc-950"
                aria-hidden="true"
              >
                <circle cx="9" cy="21" r="1" />
                <circle cx="20" cy="21" r="1" />
                <path d="M1 1h4l2.7 13.4a2 2 0 0 0 2 1.6h9.7a2 2 0 0 0 2-1.6L23 6H6" />
              </svg>
              <span>Cart</span>
              {(cart?.itemCount ?? 0) > 0 && (
                <span className="text-xs font-bold tabular-nums text-zinc-950/80">
                  · {cart?.itemCount}
                </span>
              )}
            </button>
          </div>

          <div
            ref={chatScrollRef}
            onScroll={handleChatScroll}
            className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-4 sm:px-6 pt-14 pb-3 sm:pt-6 sm:pb-3 bg-[radial-gradient(ellipse_60%_38%_at_50%_0%,rgba(16,185,129,0.065),transparent_70%)]"
          >
            {messages.length === 0 ? (
              <div className="relative max-w-[680px] mx-auto min-h-full flex flex-col items-center justify-center text-center py-6">
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 h-[320px] w-[480px] rounded-full bg-[radial-gradient(circle_at_center,rgba(16,185,129,0.085),rgba(34,197,94,0.03)_45%,transparent_72%)] blur-[100px]"
                />
                <h2 className="relative text-2xl sm:text-3xl font-semibold tracking-[-0.03em] bg-gradient-to-b from-white via-zinc-100 to-zinc-400 bg-clip-text text-transparent">
                  What would you like to eat?
                </h2>
                <div className="relative mt-7 flex flex-wrap justify-center gap-2.5 max-w-[660px]">
                  {QUICK_PROMPTS.map((item) => (
                    <button
                      key={item.title}
                      type="button"
                      disabled={streaming}
                      onClick={() => void sendMessage(item.title)}
                      className="group tg-rim h-9 pl-3.5 pr-4 rounded-full border border-zinc-800/90 bg-gradient-to-b from-[#111117] to-[#0b0b10] hover:border-emerald-500/45 hover:from-emerald-950/35 hover:to-[#0c0c12] hover:shadow-md hover:shadow-emerald-950/30 text-xs text-zinc-300 hover:text-zinc-50 inline-flex items-center gap-2 transition-colors duration-150 cursor-pointer disabled:opacity-50"
                    >
                      <QuickPromptIcon kind={item.icon} />
                      <span>{item.title}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <>
              <div className="max-w-[740px] mx-auto space-y-6 pt-4 pb-2">
                {messages.map((m, msgIndex) =>
                  m.role === 'user' ? (
                    <div key={m.id} className="flex justify-end">
                      <div className="max-w-[85%] rounded-2xl rounded-tr-sm bg-gradient-to-br from-emerald-950/75 via-emerald-950/45 to-zinc-900/95 border border-emerald-500/30 px-4 py-2.5 text-sm leading-relaxed text-zinc-50 whitespace-pre-wrap shadow-sm shadow-emerald-950/40">
                        {m.content}
                      </div>
                    </div>
                  ) : (
                    <div key={m.id} className="space-y-2.5">
                        {m.traces.length > 0 && <ToolGroupToggle traces={m.traces} />}

                        {m.isError ? (
                          <div className="rounded-2xl border border-red-500/35 bg-red-950/25 px-4 py-3 text-sm leading-relaxed text-red-200">
                            <div className="text-xs font-semibold text-red-300 mb-1">
                              Assistant unavailable
                            </div>
                            {m.content}
                          </div>
                        ) : (
                          <div className="space-y-3">
                            {m.content ? (
                              <MarkdownMessage content={m.content} />
                            ) : (
                              <div className="text-sm text-zinc-400">
                                {streaming ? (
                                  <span className="inline-flex items-center gap-2">
                                    <span>{getStreamingStatus(m.traces)}</span>
                                    <span className="inline-flex items-center gap-1" aria-hidden="true">
                                      <span className="tg-typing-dot" />
                                      <span
                                        className="tg-typing-dot"
                                        style={{ animationDelay: '160ms' }}
                                      />
                                      <span
                                        className="tg-typing-dot"
                                        style={{ animationDelay: '320ms' }}
                                      />
                                    </span>
                                  </span>
                                ) : (
                                  ''
                                )}
                              </div>
                            )}

                            {!m.isError &&
                              m.content &&
                              m.suggestedDishes &&
                              m.suggestedDishes.length > 0 &&
                              canShowAddToCart(m) && (
                                <div className="space-y-2 pt-1">
                                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                    {pickDiverseDishes(m.suggestedDishes, 4).map((dish) => {
                                      const addStatus = quickAddState[`${m.id}:${dish.dishId}`];
                                      const inCart =
                                        cart?.items.some((item) => item.dishId === dish.dishId) ??
                                        false;
                                      const dietLabel =
                                        dish.vegType === 'veg'
                                          ? 'Veg'
                                          : dish.vegType === 'egg'
                                            ? 'Egg'
                                            : 'Non-veg';
                                      return (
                                        <div
                                          key={dish.dishId}
                                          className="tg-rim rounded-xl border border-white/[0.08] bg-zinc-950/70 px-3 py-3 flex items-center justify-between gap-2.5"
                                        >
                                          <div className="min-w-0 flex-1 space-y-0.5">
                                            <div className="truncate text-sm font-medium text-zinc-100">
                                              {dish.dishName}
                                            </div>
                                            <div className="truncate text-xs text-zinc-400">
                                              {dish.restaurantName}
                                            </div>
                                            <div className="text-xs text-zinc-400/85 tabular-nums">
                                              {dietLabel} · {dish.etaMinutes} min · Spice {dish.spiceLevel}/5
                                              {dish.jainFriendly ? ' · Jain' : ''}
                                            </div>
                                          </div>
                                          <div className="flex flex-col items-end gap-1.5 shrink-0">
                                            <span className="text-xs font-semibold text-zinc-100 tabular-nums">
                                              ₹{dish.price}
                                            </span>
                                            <button
                                              type="button"
                                              disabled={streaming || addStatus === 'adding'}
                                              onClick={() => void addQuickDishToCart(m.id, dish)}
                                              className={`h-7 px-2.5 rounded-full text-xs font-semibold transition-all cursor-pointer disabled:opacity-50 ${
                                                addStatus === 'added' || inCart
                                                  ? 'bg-emerald-500/25 text-emerald-200 border border-emerald-400/45'
                                                  : 'bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 border border-emerald-400/30'
                                              }`}
                                            >
                                              {addStatus === 'adding'
                                                ? 'Adding'
                                                : addStatus === 'added'
                                                  ? 'Added'
                                                  : inCart
                                                    ? 'In cart'
                                                    : '+ Add'}
                                            </button>
                                          </div>
                                        </div>
                                      );
                                    })}
                                  </div>
                                  {quickAddError?.msgId === m.id && (
                                    <p className="text-xs text-red-300">{quickAddError.text}</p>
                                  )}
                                </div>
                              )}

                            {(canShowAddToCart(m) || (m.content && m.createdAt) || (m.content && !streaming)) && (
                              <div className="pt-1 flex items-center gap-3 flex-wrap">
                                {canShowAddToCart(m) &&
                                  (!m.suggestedDishes ||
                                    m.suggestedDishes.length === 0 ||
                                    m.suggestedDishes.length > 4) && (
                                  <button
                                    type="button"
                                    disabled={streaming}
                                    aria-expanded={openPickerMsgId === m.id}
                                    onClick={() => void openDishPicker(m)}
                                    className="h-8 px-3.5 rounded-full border border-white/[0.12] bg-white/[0.05] hover:bg-white/[0.10] disabled:opacity-50 text-zinc-200 text-xs font-medium inline-flex items-center gap-1.5 transition-all cursor-pointer"
                                  >
                                    <svg
                                      viewBox="0 0 24 24"
                                      fill="none"
                                      stroke="currentColor"
                                      strokeWidth="2.2"
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                      className="h-3.5 w-3.5"
                                      aria-hidden="true"
                                    >
                                      <circle cx="9" cy="21" r="1" />
                                      <circle cx="20" cy="21" r="1" />
                                      <path d="M1 1h4l2.7 13.4a2 2 0 0 0 2 1.6h9.7a2 2 0 0 0 2-1.6L23 6H6" />
                                    </svg>
                                    <span>
                                      {m.suggestedDishes && m.suggestedDishes.length > 4
                                        ? `View all (${m.suggestedDishes.length})`
                                        : 'Add to Cart'}
                                    </span>
                                  </button>
                                )}
                                {m.content && m.createdAt && (
                                  <button
                                    type="button"
                                    onClick={() => void copyReply(m.id, m.content)}
                                    aria-label="Copy reply"
                                    title="Copy reply"
                                    className="inline-flex items-center gap-1 text-xs text-zinc-400 hover:text-zinc-200 transition-colors cursor-pointer"
                                  >
                                    <svg
                                      viewBox="0 0 24 24"
                                      fill="none"
                                      stroke="currentColor"
                                      strokeWidth="1.9"
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                      className="h-3 w-3"
                                      aria-hidden="true"
                                    >
                                      <rect width="14" height="14" x="8" y="8" rx="2" />
                                      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
                                    </svg>
                                    <span>{copiedMsgId === m.id ? 'Copied' : 'Copy'}</span>
                                  </button>
                                )}
                                {supportsVoiceOutput && m.content && m.createdAt && (
                                  <button
                                    type="button"
                                    onClick={() => toggleSpeakReply(m.id, m.content)}
                                    aria-label={speakingMsgId === m.id ? 'Stop listening' : 'Listen to reply'}
                                    title={speakingMsgId === m.id ? 'Stop' : 'Listen'}
                                    className={`inline-flex items-center gap-1 text-xs transition-colors cursor-pointer ${
                                      speakingMsgId === m.id
                                        ? 'text-emerald-300 hover:text-emerald-200'
                                        : 'text-zinc-400 hover:text-zinc-200'
                                    }`}
                                  >
                                    {speakingMsgId === m.id ? (
                                      <svg
                                        viewBox="0 0 24 24"
                                        fill="currentColor"
                                        className="h-3 w-3"
                                        aria-hidden="true"
                                      >
                                        <rect width="12" height="12" x="6" y="6" rx="2" />
                                      </svg>
                                    ) : (
                                      <svg
                                        viewBox="0 0 24 24"
                                        fill="none"
                                        stroke="currentColor"
                                        strokeWidth="1.9"
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                        className="h-3 w-3"
                                        aria-hidden="true"
                                      >
                                        <path d="M11 5L6 9H2v6h4l5 4V5z" />
                                        <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                                        <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
                                      </svg>
                                    )}
                                    <span>{speakingMsgId === m.id ? 'Stop' : 'Listen'}</span>
                                  </button>
                                )}
                                {m.createdAt && (
                                  <time
                                    dateTime={m.createdAt}
                                    className="text-xs text-zinc-500 tabular-nums"
                                  >
                                    {formatMessageTimestamp(m.createdAt)}
                                  </time>
                                )}
                              </div>
                            )}

                            {!streaming &&
                              msgIndex === messages.length - 1 &&
                              Boolean(m.content) && (
                                <div className="pt-1 flex flex-wrap gap-1.5">
                                  {getFollowUpSuggestions(
                                    m,
                                    (cart?.itemCount ?? 0) > 0,
                                    Boolean(activeOrderId)
                                  ).map((chip) => (
                                    <button
                                      key={chip}
                                      type="button"
                                      onClick={() => void sendMessage(chip)}
                                      className="tg-rim min-h-9 px-3.5 py-1.5 rounded-full border border-zinc-800/80 bg-[#0d0d13] hover:border-zinc-700 hover:bg-zinc-900 text-sm text-zinc-200 hover:text-white transition-colors duration-150 cursor-pointer"
                                    >
                                      {chip}
                                    </button>
                                  ))}
                                </div>
                              )}
                          </div>
                        )}
                    </div>
                  )
                )}
              </div>
              <div ref={endRef} />
              </>
            )}
          </div>

          <div className="relative shrink-0 px-4 sm:px-6 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2 bg-gradient-to-t from-[#050507] via-[#050507] to-transparent">
            {messages.length > 0 && !isNearBottom && (
              <div className="flex justify-center mb-2 pointer-events-none">
                <button
                  type="button"
                  onClick={jumpToLatest}
                  className="pointer-events-auto h-7 px-3 rounded-full border border-zinc-700/90 bg-[#0d0d13]/95 backdrop-blur hover:bg-zinc-800 text-xs font-medium text-zinc-200 shadow-lg shadow-black/50 inline-flex items-center gap-1 transition-colors cursor-pointer"
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="h-3 w-3"
                    aria-hidden="true"
                  >
                    <path d="M12 5v14" />
                    <path d="m19 12-7 7-7-7" />
                  </svg>
                  <span>Jump to latest</span>
                </button>
              </div>
            )}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (voiceMode) exitVoiceMode();
                void sendMessage(input);
              }}
              className={`tg-rim max-w-[740px] mx-auto flex items-center gap-2 rounded-full border pl-4 pr-1.5 py-1.5 transition-all duration-200 ${
                voiceMode
                  ? 'border-emerald-400/75 bg-emerald-950/20 ring-2 ring-emerald-500/20'
                  : 'border-zinc-800/90 bg-[#0d0d12]/95 backdrop-blur focus-within:border-emerald-500/65 focus-within:ring-2 focus-within:ring-emerald-500/18'
              }`}
            >
              <input
                value={input}
                onChange={(e) => setInput(e.target.value)}
                disabled={streaming}
                placeholder={
                  voiceMode
                    ? voicePhase === 'listening'
                      ? 'Listening... speak your order'
                      : voicePhase === 'speaking'
                        ? 'Speaking reply... tap waveform to stop'
                        : 'Thinking...'
                    : 'Ask Genie what to order...'
                }
                className="min-w-0 flex-1 h-9 bg-transparent text-sm text-zinc-100 placeholder-zinc-500 focus:outline-none disabled:opacity-50"
              />
              {supportsVoiceInput && (
                <button
                  type="button"
                  onClick={toggleVoiceMode}
                  aria-pressed={voiceMode}
                  aria-label={voiceMode ? 'Exit live voice mode' : 'Start live voice mode'}
                  title={voiceMode ? 'Exit live voice mode' : 'Live voice ordering'}
                  className={`h-9 w-9 shrink-0 rounded-full flex items-center justify-center transition-all cursor-pointer ${
                    voiceMode
                      ? 'bg-gradient-to-r from-emerald-500 to-green-400 text-zinc-950 shadow-sm shadow-emerald-500/30'
                      : 'text-zinc-400 hover:text-emerald-300 hover:bg-zinc-800/80'
                  }`}
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    className="h-4 w-4"
                    aria-hidden="true"
                  >
                    <line
                      x1="4" y1="10" x2="4" y2="14"
                      className={voiceMode ? 'tg-wave-bar' : undefined}
                      style={voiceMode ? { animationDelay: '0ms' } : undefined}
                    />
                    <line
                      x1="8" y1="6" x2="8" y2="18"
                      className={voiceMode ? 'tg-wave-bar' : undefined}
                      style={voiceMode ? { animationDelay: '120ms' } : undefined}
                    />
                    <line
                      x1="12" y1="3" x2="12" y2="21"
                      className={voiceMode ? 'tg-wave-bar' : undefined}
                      style={voiceMode ? { animationDelay: '240ms' } : undefined}
                    />
                    <line
                      x1="16" y1="7" x2="16" y2="17"
                      className={voiceMode ? 'tg-wave-bar' : undefined}
                      style={voiceMode ? { animationDelay: '120ms' } : undefined}
                    />
                    <line
                      x1="20" y1="10" x2="20" y2="14"
                      className={voiceMode ? 'tg-wave-bar' : undefined}
                      style={voiceMode ? { animationDelay: '0ms' } : undefined}
                    />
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
          </div>
        </main>

        {railOpen && (
          <div
            aria-hidden="true"
            onClick={() => dispatchOverlay({ type: 'CLOSE_DRAWER', drawer: 'cart' })}
            className="fixed inset-0 z-30 bg-black/60 backdrop-blur-[2px]"
          />
        )}
        <aside
          aria-label="Cart"
          className={`${
            railOpen ? 'flex' : 'hidden'
          } fixed inset-y-0 right-0 z-40 flex-col w-[min(360px,92vw)] shrink-0 border-l border-zinc-800/70 bg-[#09090d] min-h-0 shadow-2xl`}
        >
              <div className="shrink-0 h-14 px-4 flex items-center justify-between bg-[#09090d]">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-semibold text-zinc-100">Cart</h3>
                  <span className="text-xs text-zinc-500 tabular-nums">
                    {cart?.itemCount ?? 0} {(cart?.itemCount ?? 0) === 1 ? 'item' : 'items'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => dispatchOverlay({ type: 'CLOSE_DRAWER', drawer: 'cart' })}
                  aria-label="Close cart"
                  className="h-8 w-8 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/80 flex items-center justify-center cursor-pointer shrink-0"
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
                    <path d="m9 18 6-6-6-6" />
                  </svg>
                </button>
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto flex flex-col pb-[env(safe-area-inset-bottom)]">
            {sideError && (
              <div className="mx-3 mt-1 mb-2 shrink-0 rounded-xl border border-red-500/30 bg-red-950/25 px-3.5 py-2.5 text-xs text-red-200">
                {sideError}
              </div>
            )}

              <div className="flex flex-col gap-2.5 px-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
                <button
                  type="button"
                  aria-expanded={groupOrderModalOpen}
                  aria-haspopup="dialog"
                  onClick={() => {
                    setGroupOrderError('');
                    dispatchOverlay({ type: 'OPEN_MODAL', modal: { kind: 'groupOrder' } });
                  }}
                  className="shrink-0 w-full rounded-2xl border border-zinc-800/75 bg-[#0d0d13] hover:bg-zinc-900 hover:border-zinc-700 px-4 py-3 flex items-center justify-between gap-2 text-xs font-medium text-zinc-200 transition-colors cursor-pointer"
                >
                  <span className="flex items-center gap-2">
                    <svg
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.9"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      className="h-3.5 w-3.5 text-zinc-400"
                      aria-hidden="true"
                    >
                      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                      <circle cx="9" cy="7" r="4" />
                      <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
                      <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                    </svg>
                    <span>Group Order</span>
                  </span>
                  {groupOrders.some((g) => g.status === 'OPEN') ? (
                    <span className="text-[11px] font-semibold tabular-nums text-emerald-400">
                      {groupOrders.filter((g) => g.status === 'OPEN').length} open
                    </span>
                  ) : (
                    <span className="text-[11px] text-zinc-500">Start or join</span>
                  )}
                </button>

                <section className="shrink-0 rounded-2xl border border-zinc-800/75 bg-[#0d0d13] px-4 py-3.5">
                  {(!cart || cart.items.length === 0) && (
                    <div className="py-6 text-center text-xs text-zinc-500">
                      Your cart is empty. Ask Genie for safe menu options.
                    </div>
                  )}

                  {cart && cart.items.length > 0 && (
                    <div>
                      <div className="text-xs text-zinc-400 mb-2">
                        {cart.restaurantName} · ETA ~{cart.etaMinutes} min
                      </div>
                      <div className="space-y-2.5">
                        {cart.items.map((item) => (
                          <div
                            key={item.dishId}
                            className="flex items-center justify-between gap-2"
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
                                aria-label={`Decrease quantity of ${item.dishName}`}
                                onClick={() => void updateCartItem(item.dishId, item.quantity - 1)}
                                className="h-8 w-8 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-200 cursor-pointer"
                              >
                                -
                              </button>
                              <span className="w-5 text-center text-xs tabular-nums">
                                {item.quantity}
                              </span>
                              <button
                                type="button"
                                aria-label={`Increase quantity of ${item.dishName}`}
                                onClick={() => void updateCartItem(item.dishId, item.quantity + 1)}
                                className="h-8 w-8 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-200 cursor-pointer"
                              >
                                +
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>

                      <div className="mt-3 rounded-xl bg-[#07070b] p-3 space-y-1.5 text-xs">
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
                          className="mt-4 w-full h-10 rounded-full bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-xs transition-colors cursor-pointer"
                        >
                          Preview order
                        </button>
                      ) : (
                        <div className="mt-4 space-y-2.5">
                          <div className="rounded-xl bg-[#050507] border border-zinc-800/90 overflow-hidden text-[11px]">
                            <div className="px-3 py-2 bg-[#0b0b10] flex items-center justify-between">
                              <span className="font-semibold text-zinc-200 tracking-tight">
                                Safety clearance
                              </span>
                              <span
                                className={`inline-flex items-center gap-1 font-mono text-[10px] font-semibold ${
                                  preview.requiresHighBudgetConfirm
                                    ? 'text-amber-300'
                                    : 'text-emerald-400'
                                }`}
                              >
                                {preview.requiresHighBudgetConfirm ? (
                                  <svg
                                    viewBox="0 0 24 24"
                                    fill="none"
                                    stroke="currentColor"
                                    strokeWidth="2.2"
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    className="h-3 w-3"
                                    aria-hidden="true"
                                  >
                                    <rect width="18" height="11" x="3" y="11" rx="2" />
                                    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                                  </svg>
                                ) : (
                                  <svg
                                    viewBox="0 0 24 24"
                                    fill="none"
                                    stroke="currentColor"
                                    strokeWidth="2.2"
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    className="h-3 w-3"
                                    aria-hidden="true"
                                  >
                                    <path d="m9 12 2 2 4-4" />
                                    <circle cx="12" cy="12" r="9" />
                                  </svg>
                                )}
                                {preview.requiresHighBudgetConfirm ? 'LOCKED' : 'PASSED'}
                              </span>
                            </div>
                            <div className="px-3 py-2 space-y-1.5 font-mono">
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-zinc-500">Restaurant</span>
                                <span className="text-emerald-300">OPEN</span>
                              </div>
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-zinc-500">Diet & allergens</span>
                                <span className="text-emerald-300">CLEAN</span>
                              </div>
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-zinc-500">Budget</span>
                                <span
                                  className={`tabular-nums ${
                                    preview.requiresHighBudgetConfirm || preview.total > user.budget
                                      ? 'text-amber-300'
                                      : 'text-zinc-200'
                                  }`}
                                >
                                  {preview.requiresHighBudgetConfirm
                                    ? `₹${preview.total} (>₹2,000)`
                                    : `₹${preview.total} / ₹${user.budget}`}
                                </span>
                              </div>
                              <div className="pt-2 flex flex-col gap-0.5">
                                <span className="text-zinc-500">Single-use confirmation_id</span>
                                <span className="text-zinc-300 break-all">
                                  {preview.confirmationId}
                                </span>
                              </div>
                            </div>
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
                            className="w-full h-10 rounded-full bg-emerald-500 hover:bg-emerald-400 disabled:bg-zinc-800 disabled:text-zinc-500 text-zinc-950 font-semibold text-xs transition-colors cursor-pointer disabled:cursor-not-allowed"
                          >
                            Confirm & place order (₹{preview.total})
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </section>
              </div>
              </div>
            </aside>
      </div>

      {threadContextMenu && (
        <div
          role="menu"
          style={{ left: threadContextMenu.x, top: threadContextMenu.y }}
          onClick={(e) => e.stopPropagation()}
          className="tg-rim fixed z-50 w-36 rounded-xl border border-zinc-800/90 bg-[#0d0d13] shadow-2xl shadow-black/80 p-1 space-y-0.5"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => startRenameThread(threadContextMenu.thread)}
            className="w-full h-8 px-2.5 rounded-lg text-left text-xs text-zinc-200 hover:bg-zinc-800/80 flex items-center gap-2 transition-colors cursor-pointer"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.9"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="h-3.5 w-3.5 text-zinc-400"
              aria-hidden="true"
            >
              <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
            </svg>
            <span>Rename</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = threadContextMenu.thread;
              setThreadContextMenu(null);
              void handleDeleteThread(target);
            }}
            className="w-full h-8 px-2.5 rounded-lg text-left text-xs text-rose-300 hover:bg-rose-950/40 flex items-center gap-2 transition-colors cursor-pointer"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.9"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="h-3.5 w-3.5"
              aria-hidden="true"
            >
              <path d="M3 6h18" />
              <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
              <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
            </svg>
            <span>Delete</span>
          </button>
        </div>
      )}

      {ordersModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'orders' })}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Orders"
            onClick={(e) => e.stopPropagation()}
            className="tg-rim tg-modal-in w-full max-w-md max-h-[90vh] overflow-y-auto rounded-2xl border border-zinc-700/80 bg-[#0d0d13] shadow-2xl shadow-black/70 p-5 space-y-4"
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-zinc-50">Orders</h3>
                <p className="text-[11px] text-zinc-500 mt-0.5">
                  Track live status, edit early orders in cart, or cancel.
                </p>
              </div>
              <button
                type="button"
                onClick={() => dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'orders' })}
                aria-label="Close Orders"
                className="h-9 w-9 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/80 flex items-center justify-center cursor-pointer shrink-0"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4" aria-hidden="true">
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
              </button>
            </div>

            {orders.length === 0 ? (
              <div className="rounded-xl bg-[#07070b] py-8 text-center text-xs text-zinc-500">
                No orders yet.
              </div>
            ) : (
              <div className="space-y-2.5">
                {orders.map((order) => {
                  const idx = LIFECYCLE.indexOf(order.status);
                  const cancelled = order.status === 'CANCELLED';
                  const canCancel = !cancelled && idx >= 0 && idx < 3;
                  return (
                    <div key={order.id} className="rounded-xl bg-[#07070b] p-3 space-y-1.5">
                      <div className="flex items-center justify-between text-xs gap-2">
                        <span className="font-medium text-zinc-100 truncate">
                          {order.restaurantName}
                        </span>
                        <span className="tabular-nums text-emerald-400 shrink-0">
                          ₹{order.total}
                        </span>
                      </div>
                      <div className="font-mono text-[10px] text-zinc-500">
                        {order.id} · {order.status}
                      </div>
                      <div className="flex gap-1 pt-0.5">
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
                        <div className="pt-1 flex items-center gap-3">
                          {order.items && order.items.length > 0 && (
                            <button
                              type="button"
                              onClick={() => {
                                dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'orders' });
                                dispatchOverlay({ type: 'OPEN_DRAWER', drawer: 'cart' });
                                void editOrderInCart(order);
                              }}
                              className="text-[11px] text-emerald-400 hover:text-emerald-300 cursor-pointer"
                            >
                              Edit in cart
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void cancelOrderById(order.id)}
                            className="text-[11px] text-red-400 hover:text-red-300 cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {groupOrderModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'groupOrder' })}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Group Order"
            onClick={(e) => e.stopPropagation()}
            className="tg-rim tg-modal-in w-full max-w-md max-h-[90vh] overflow-y-auto rounded-2xl border border-zinc-700/80 bg-[#0d0d13] shadow-2xl shadow-black/70 p-5 space-y-4"
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-zinc-50">Group Order</h3>
                <p className="text-[11px] text-zinc-500 mt-0.5">
                  Share an invite link from your current cart or join one with a code.
                </p>
              </div>
              <button
                type="button"
                onClick={() => dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'groupOrder' })}
                aria-label="Close Group Order"
                className="h-9 w-9 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/80 flex items-center justify-center cursor-pointer shrink-0"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4" aria-hidden="true">
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
              </button>
            </div>

            {groupOrderError && (
              <div className="rounded-xl border border-red-500/30 bg-red-950/25 px-3.5 py-2.5 text-xs text-red-200">
                {groupOrderError}
              </div>
            )}

            <div className="rounded-xl bg-[#07070b] p-3 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-xs font-medium text-zinc-200 truncate">
                  {cart?.restaurantName ? `Start from ${cart.restaurantName}` : 'Start a group link'}
                </div>
                <div className="text-[11px] text-zinc-500 mt-0.5">
                  {cart?.restaurantId
                    ? `${cart.itemCount} ${cart.itemCount === 1 ? 'item' : 'items'} in your cart`
                    : 'Add at least one dish to your cart first'}
                </div>
              </div>
              <button
                type="button"
                disabled={!cart?.restaurantId}
                onClick={() => void startGroupOrder()}
                className="h-8 px-3.5 rounded-full bg-emerald-500 hover:bg-emerald-400 disabled:bg-zinc-800 disabled:text-zinc-500 text-zinc-950 text-xs font-semibold transition-colors cursor-pointer disabled:cursor-not-allowed shrink-0"
              >
                Start link
              </button>
            </div>

            <form onSubmit={(e) => void joinGroupOrder(e)} className="flex gap-2">
              <input
                value={joinCode}
                onChange={(e) => setJoinCode(e.target.value)}
                placeholder="grp_invite_code"
                className="min-w-0 flex-1 h-9 rounded-lg border border-zinc-800 bg-[#050507] px-2.5 text-xs font-mono text-zinc-100 placeholder-zinc-600 focus:border-emerald-500/70 focus:outline-none"
              />
              <button
                type="submit"
                className="h-9 px-3.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-xs font-medium text-zinc-200 cursor-pointer shrink-0"
              >
                Join
              </button>
            </form>

            {groupOrders.length > 0 && (
              <div className="space-y-2.5">
                <div className="text-[11px] font-medium text-zinc-400">
                  Active & recent ({groupOrders.length})
                </div>
                {groupOrders.map((g) => (
                  <div key={g.id} className="rounded-xl bg-[#07070b] p-3 space-y-1.5">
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
                          <li
                            key={`${item.participantName}-${item.dishId}`}
                            className="truncate"
                          >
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
          </div>
        </div>
      )}

      {preferencesModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'preferences' })}
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-label="Profile"
            onSubmit={saveProfile}
            onClick={(e) => e.stopPropagation()}
            className="tg-rim tg-modal-in w-full max-w-md max-h-[92vh] overflow-y-auto rounded-2xl border border-zinc-700/80 bg-[#0d0d13] shadow-2xl shadow-black/70 p-4 space-y-2.5"
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-zinc-50">Profile</h3>
              <button
                type="button"
                onClick={() => dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'preferences' })}
                aria-label="Close profile"
                className="h-8 w-8 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer flex items-center justify-center"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4" aria-hidden="true">
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
              </button>
            </div>

            {profileError && (
              <div className="rounded-xl border border-red-500/40 bg-red-950/30 px-3 py-1.5 text-xs text-red-200">
                {profileError}
              </div>
            )}
            {profileSaved && (
              <div className="rounded-xl border border-emerald-500/35 bg-emerald-950/30 px-3 py-1.5 text-xs text-emerald-300">
                Profile saved.
              </div>
            )}

            <div
              role="tablist"
              aria-label="Profile sections"
              className="grid grid-cols-2 gap-1 rounded-xl border border-zinc-800 bg-[#050507] p-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={profileTab === 'details'}
                onClick={() => setProfileTab('details')}
                className={`h-8 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
                  profileTab === 'details'
                    ? 'bg-zinc-800 text-zinc-50 shadow-sm'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                Details
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={profileTab === 'diet'}
                onClick={() => setProfileTab('diet')}
                className={`h-8 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
                  profileTab === 'diet'
                    ? 'bg-zinc-800 text-zinc-50 shadow-sm'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                Preferences
              </button>
            </div>

            {profileTab === 'details' ? (
              <div className="space-y-2.5">
                <div className="space-y-1">
                  <label htmlFor="pref-name" className="block text-xs font-medium text-zinc-400">
                    Name
                  </label>
                  <input
                    id="pref-name"
                    value={profileName}
                    onChange={(e) => setProfileName(e.target.value)}
                    placeholder="Your name"
                    className="w-full h-9 rounded-xl border border-zinc-800 bg-[#050507] px-3 text-left text-xs leading-normal text-zinc-100 placeholder-zinc-500 focus:border-emerald-500/70 focus:outline-none"
                  />
                </div>

                <div className="space-y-1">
                  <label htmlFor="pref-city" className="block text-xs font-medium text-zinc-400">
                    City
                  </label>
                  <div className="relative">
                    <select
                      id="pref-city"
                      value={profileCity}
                      onChange={(e) => setProfileCity(e.target.value)}
                      className="w-full h-9 appearance-none rounded-xl border border-zinc-800 bg-[#050507] pl-3 pr-8 py-0 text-left text-xs leading-9 text-zinc-100 focus:border-emerald-500/70 focus:outline-none cursor-pointer"
                    >
                      {CITIES.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                    <svg
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-zinc-500"
                      aria-hidden="true"
                    >
                      <path d="m6 9 6 6 6-6" />
                    </svg>
                  </div>
                </div>

                <div className="space-y-1">
                  <label htmlFor="pref-address" className="block text-xs font-medium text-zinc-400">
                    Delivery address
                  </label>
                  <input
                    id="pref-address"
                    value={profileAddress}
                    onChange={(e) => setProfileAddress(e.target.value)}
                    placeholder="Street, area, landmark"
                    className="w-full h-9 rounded-xl border border-zinc-800 bg-[#050507] px-3 text-left text-xs leading-normal text-zinc-100 placeholder-zinc-500 focus:border-emerald-500/70 focus:outline-none"
                  />
                </div>
              </div>
            ) : (
              <div className="space-y-2.5">
                <div className="space-y-1">
                  <label htmlFor="pref-diet" className="block text-xs font-medium text-zinc-400">
                    Diet
                  </label>
                  <div className="relative">
                    <select
                      id="pref-diet"
                      value={profileDiet}
                      onChange={(e) => setProfileDiet(e.target.value as Diet)}
                      className="w-full h-9 appearance-none rounded-xl border border-zinc-800 bg-[#050507] pl-3 pr-8 py-0 text-left text-xs leading-9 text-zinc-100 focus:border-emerald-500/70 focus:outline-none cursor-pointer"
                    >
                      {(Object.keys(DIET_LABELS) as Diet[]).map((d) => (
                        <option key={d} value={d}>
                          {DIET_LABELS[d]}
                        </option>
                      ))}
                    </select>
                    <svg
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-zinc-500"
                      aria-hidden="true"
                    >
                      <path d="m6 9 6 6 6-6" />
                    </svg>
                  </div>
                </div>

                <div className="space-y-1">
                  <label htmlFor="pref-allergens" className="block text-xs font-medium text-zinc-400">
                    Allergens
                  </label>
                  <input
                    id="pref-allergens"
                    value={profileAllergens}
                    onChange={(e) => setProfileAllergens(e.target.value)}
                    placeholder="Peanut, Egg, Dairy"
                    className="w-full h-9 rounded-xl border border-zinc-800 bg-[#050507] px-3 text-left text-xs leading-normal text-zinc-100 placeholder-zinc-500 focus:border-emerald-500/70 focus:outline-none"
                  />
                </div>

                <div className="space-y-1">
                  <label htmlFor="pref-budget" className="block text-xs font-medium text-zinc-400">
                    Default budget (₹)
                  </label>
                  <input
                    id="pref-budget"
                    type="number"
                    min="1"
                    value={profileBudget}
                    onChange={(e) => setProfileBudget(e.target.value)}
                    className="w-full h-9 rounded-xl border border-zinc-800 bg-[#050507] px-3 text-left text-xs leading-normal text-zinc-100 tabular-nums focus:border-emerald-500/70 focus:outline-none"
                  />
                </div>
              </div>
            )}

            <div className="rounded-xl bg-[#07070b] p-2.5 space-y-1">
              <div className="text-xs font-medium text-zinc-300">Always enforced in code</div>
              <ul className="space-y-0.5 text-xs leading-snug text-zinc-500">
                <li className="flex items-baseline gap-1.5">
                  <span aria-hidden="true" className="text-zinc-600 shrink-0">–</span>
                  <span>Closed restaurants and unsafe diet/allergen items blocked</span>
                </li>
                <li className="flex items-baseline gap-1.5">
                  <span aria-hidden="true" className="text-zinc-600 shrink-0">–</span>
                  <span>Egg checked as both diet type and allergen</span>
                </li>
                <li className="flex items-baseline gap-1.5">
                  <span aria-hidden="true" className="text-zinc-600 shrink-0">–</span>
                  <span>Prompt-injection menu text stripped before Genie</span>
                </li>
                <li className="flex items-baseline gap-1.5">
                  <span aria-hidden="true" className="text-zinc-600 shrink-0">–</span>
                  <span>Single-use confirmation_id; &gt;₹2,000 double confirm</span>
                </li>
              </ul>
            </div>

            <div className="flex gap-2 pt-0.5">
              <button
                type="submit"
                className="flex-1 h-9 rounded-full bg-gradient-to-r from-emerald-500 to-green-400 hover:from-emerald-400 hover:to-green-300 text-zinc-950 font-semibold text-xs transition-colors cursor-pointer"
              >
                Save profile
              </button>
              <button
                type="button"
                onClick={() => dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'preferences' })}
                className="h-9 px-4 rounded-full border border-zinc-800 bg-[#14141b] hover:border-zinc-700 text-zinc-300 text-xs font-medium cursor-pointer"
              >
                Close
              </button>
            </div>
          </form>
        </div>
      )}

      {openPickerMsgId && (
        <div
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'picker' })}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Select dishes to add to cart"
            onClick={(e) => e.stopPropagation()}
            className="tg-rim tg-modal-in w-full max-w-md rounded-2xl border border-zinc-700/80 bg-[#0d0d13] shadow-2xl shadow-black/70 p-5 space-y-4"
          >
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-zinc-50">Add discussed dishes</h3>
                <p className="text-[11px] text-zinc-500 mt-0.5">
                  Safe options checked against your diet and allergens.
                </p>
              </div>
              <button
                type="button"
                onClick={() => dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'picker' })}
                aria-label="Close dish selector"
                className="h-9 w-9 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer flex items-center justify-center"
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
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
              </button>
            </div>

            {pickerLoading ? (
              <p className="text-xs text-zinc-400 py-4 text-center">
                Loading safe menu options...
              </p>
            ) : pickerDishes.length === 0 ? (
              <p className="text-xs text-zinc-500 py-4 text-center">
                No safe dishes were inspected in this reply. Ask Genie to check a restaurant menu first.
              </p>
            ) : (
              <div className="max-h-72 overflow-y-auto overflow-x-hidden space-y-1 pr-1">
                {pickerDishes.map((d) => {
                  const checked = selectedDishIds.includes(d.dishId);
                  return (
                    <label
                      key={d.dishId}
                      className="py-2.5 flex items-start gap-3 cursor-pointer hover:bg-zinc-900/50 rounded-xl px-2 min-w-0 transition-colors"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleDishSelection(d.dishId)}
                        className="mt-1 accent-emerald-500 shrink-0"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-medium text-zinc-100 truncate">
                            {d.dishName}
                          </span>
                          <span className="text-xs font-semibold text-emerald-400 tabular-nums shrink-0">
                            ₹{d.price}
                          </span>
                        </div>
                        <div className="text-[11px] text-zinc-500 truncate mt-0.5">
                          {d.restaurantName} · spice {d.spiceLevel}/5 · ~{d.etaMinutes}m
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}

            {pickerStatus === 'DIFFERENT_RESTAURANT' ? (
              <div className="rounded-xl border border-amber-500/35 bg-amber-950/30 p-3 text-xs text-amber-200 space-y-2.5">
                <p>
                  Your cart already has items from {cart?.restaurantName}. Replace cart to switch restaurants?
                </p>
                <button
                  type="button"
                  onClick={() => void addSelectedDishesToCart(true)}
                  className="w-full h-9 rounded-full bg-amber-400 hover:bg-amber-300 text-zinc-950 font-semibold text-xs cursor-pointer"
                >
                  Replace cart & add selected
                </button>
              </div>
            ) : (
              pickerStatus && (
                <p className="text-xs text-emerald-300">{pickerStatus}</p>
              )
            )}

            <div className="flex gap-2 pt-1">
              {pickerDishes.length > 0 && (
                <button
                  type="button"
                  disabled={selectedDishIds.length === 0}
                  onClick={() => void addSelectedDishesToCart(false)}
                  className="flex-1 h-10 rounded-full bg-gradient-to-r from-emerald-500 to-green-400 hover:from-emerald-400 hover:to-green-300 disabled:from-zinc-800 disabled:to-zinc-800 disabled:text-zinc-500 text-zinc-950 font-semibold text-xs transition-all cursor-pointer disabled:cursor-not-allowed tabular-nums"
                >
                  {selectedDishIds.length === 0
                    ? 'Select dishes to add'
                    : `Add ${selectedDishIds.length} selected to Cart`}
                </button>
              )}
              <button
                type="button"
                onClick={() => dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'picker' })}
                className="h-10 px-4 rounded-full border border-zinc-800 bg-[#14141b] hover:border-zinc-700 text-zinc-300 text-xs font-medium cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {accountModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'account' })}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Manage account"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg rounded-3xl border border-zinc-800/90 bg-[#0d0d13] shadow-[inset_0_1px_0_0_rgba(255,255,255,0.06),0_24px_60px_-12px_rgba(0,0,0,0.85)] p-6 space-y-5"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <div className="h-10 w-10 shrink-0 rounded-xl bg-zinc-800/70 border border-zinc-700/60 flex items-center justify-center text-zinc-200">
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="h-4 w-4"
                    aria-hidden="true"
                  >
                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                    <path d="m9 12 2 2 4-4" />
                  </svg>
                </div>
                <div className="min-w-0">
                  <h3 className="text-base font-semibold tracking-tight text-zinc-50">
                    Account & security
                  </h3>
                  <p className="text-xs text-zinc-400 mt-0.5 leading-relaxed">
                    Change your login email, rotate your password, or permanently delete your account. Signed in as{' '}
                    <span className="font-mono text-zinc-200">{user.email}</span>.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'account' })}
                aria-label="Close account modal"
                className="h-9 w-9 shrink-0 rounded-xl text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/80 transition-colors cursor-pointer flex items-center justify-center text-lg leading-none"
              >
                ×
              </button>
            </div>

            <div className="flex gap-1 rounded-2xl bg-[#07070b] p-1">
              {(['email', 'password', 'delete'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => {
                    setAccountModalTab(tab);
                    setAccountCurrentPassword('');
                    setAccountNewPassword('');
                    setAccountError('');
                    setAccountSuccess('');
                  }}
                  className={`flex-1 h-9 rounded-xl text-xs font-medium transition-colors cursor-pointer ${
                    accountModalTab === tab
                      ? tab === 'delete'
                        ? 'bg-rose-950/50 text-rose-200 border border-rose-500/35 shadow-sm'
                        : 'bg-[#14141b] text-zinc-100 border border-zinc-700/70 shadow-sm'
                      : 'text-zinc-400 hover:text-zinc-200 border border-transparent'
                  }`}
                >
                  {tab === 'email' ? 'Email' : tab === 'password' ? 'Password' : 'Delete account'}
                </button>
              ))}
            </div>

            {accountError && (
              <div className="rounded-xl border border-red-500/40 bg-red-950/30 px-3.5 py-2.5 text-xs text-red-200">
                {accountError}
              </div>
            )}
            {accountSuccess && (
              <div className="rounded-xl border border-emerald-500/35 bg-emerald-950/30 px-3.5 py-2.5 text-xs text-emerald-300 flex items-center gap-2">
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="h-3.5 w-3.5 shrink-0"
                  aria-hidden="true"
                >
                  <path d="m9 12 2 2 4-4" />
                  <circle cx="12" cy="12" r="9" />
                </svg>
                <span>{accountSuccess}</span>
              </div>
            )}

            {accountModalTab === 'email' && (
              <form onSubmit={(e) => void handleChangeEmail(e)} className="space-y-4">
                <div className="rounded-2xl bg-[#07070b] p-4 space-y-4">
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    Change the email address used to sign in. Your profile, cart, and orders stay intact.
                  </p>
                  <div className="space-y-1.5">
                    <label className="block text-xs font-medium text-zinc-300">New email</label>
                    <input
                      type="email"
                      required
                      value={accountNewEmail}
                      onChange={(e) => setAccountNewEmail(e.target.value)}
                      className="w-full h-10 rounded-xl border border-zinc-800 bg-[#0d0d13] px-3 text-sm text-zinc-100 focus:border-emerald-500/70 focus:outline-none transition-colors"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="block text-xs font-medium text-zinc-300">
                      Current password
                    </label>
                    <input
                      type="password"
                      autoComplete="current-password"
                      required
                      value={accountCurrentPassword}
                      onChange={(e) => setAccountCurrentPassword(e.target.value)}
                      className="w-full h-10 rounded-xl border border-zinc-800 bg-[#0d0d13] px-3 text-sm text-zinc-100 focus:border-emerald-500/70 focus:outline-none transition-colors"
                    />
                    <p className="text-[11px] text-zinc-500">
                      Required to verify ownership before changing your login email.
                    </p>
                  </div>
                </div>
                <div className="flex items-center justify-end gap-2.5">
                  <button
                    type="button"
                    onClick={() => dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'account' })}
                    className="h-10 px-4 rounded-full border border-zinc-800 bg-[#14141b] hover:border-zinc-700 text-zinc-300 text-xs font-medium transition-colors cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={accountBusy}
                    className="h-10 px-5 rounded-full bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-zinc-950 font-semibold text-xs transition-colors cursor-pointer shadow-sm shadow-emerald-500/20"
                  >
                    {accountBusy ? 'Updating...' : 'Update email'}
                  </button>
                </div>
              </form>
            )}

            {accountModalTab === 'password' && (
              <form onSubmit={(e) => void handleChangePassword(e)} className="space-y-4">
                <div className="rounded-2xl bg-[#07070b] p-4 space-y-4">
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    Set a new password for future logins. This session stays signed in, and all other active sessions are signed out automatically.
                  </p>
                  <div className="space-y-1.5">
                    <label className="block text-xs font-medium text-zinc-300">
                      Current password
                    </label>
                    <input
                      type="password"
                      autoComplete="current-password"
                      required
                      value={accountCurrentPassword}
                      onChange={(e) => setAccountCurrentPassword(e.target.value)}
                      className="w-full h-10 rounded-xl border border-zinc-800 bg-[#0d0d13] px-3 text-sm text-zinc-100 focus:border-emerald-500/70 focus:outline-none transition-colors"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="block text-xs font-medium text-zinc-300">New password</label>
                    <input
                      type="password"
                      autoComplete="new-password"
                      required
                      minLength={6}
                      value={accountNewPassword}
                      onChange={(e) => setAccountNewPassword(e.target.value)}
                      placeholder="At least 6 characters"
                      className="w-full h-10 rounded-xl border border-zinc-800 bg-[#0d0d13] px-3 text-sm text-zinc-100 placeholder-zinc-600 focus:border-emerald-500/70 focus:outline-none transition-colors"
                    />
                    <p className="text-[11px] text-zinc-500">
                      Updating your password signs out all other active sessions automatically.
                    </p>
                  </div>
                </div>
                <div className="flex items-center justify-end gap-2.5">
                  <button
                    type="button"
                    onClick={() => dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'account' })}
                    className="h-10 px-4 rounded-full border border-zinc-800 bg-[#14141b] hover:border-zinc-700 text-zinc-300 text-xs font-medium transition-colors cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={accountBusy}
                    className="h-10 px-5 rounded-full bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-zinc-950 font-semibold text-xs transition-colors cursor-pointer shadow-sm shadow-emerald-500/20"
                  >
                    {accountBusy ? 'Updating...' : 'Update password'}
                  </button>
                </div>
              </form>
            )}

            {accountModalTab === 'delete' && (
              <form onSubmit={(e) => void handleDeleteAccount(e)} className="space-y-4">
                <div className="rounded-2xl border border-rose-500/25 bg-rose-950/15 p-4 space-y-3.5">
                  <div className="flex items-start gap-2.5">
                    <svg
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.9"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      className="h-4 w-4 text-rose-400 shrink-0 mt-0.5"
                      aria-hidden="true"
                    >
                      <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                      <line x1="12" y1="9" x2="12" y2="13" />
                      <line x1="12" y1="17" x2="12.01" y2="17" />
                    </svg>
                    <div className="space-y-0.5">
                      <div className="text-xs font-semibold text-rose-200">Permanent action</div>
                      <p className="text-[11px] text-rose-200/75 leading-relaxed">
                        This permanently deletes your profile, active sessions, cart, orders, group orders, and chat history. It cannot be undone.
                      </p>
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <label className="block text-xs font-medium text-rose-200/90">
                      Confirm with current password
                    </label>
                    <input
                      type="password"
                      autoComplete="current-password"
                      required
                      value={accountCurrentPassword}
                      onChange={(e) => setAccountCurrentPassword(e.target.value)}
                      className="w-full h-10 rounded-xl border border-rose-500/30 bg-[#07070b] px-3 text-sm text-zinc-100 focus:border-rose-400 focus:outline-none transition-colors"
                    />
                  </div>
                </div>
                <div className="flex items-center justify-end gap-2.5">
                  <button
                    type="button"
                    onClick={() => dispatchOverlay({ type: 'CLOSE_MODAL', kind: 'account' })}
                    className="h-10 px-4 rounded-full border border-zinc-800 bg-[#14141b] hover:border-zinc-700 text-zinc-300 text-xs font-medium transition-colors cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={accountBusy}
                    className="h-10 px-5 rounded-full bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white font-semibold text-xs transition-colors cursor-pointer"
                  >
                    {accountBusy ? 'Deleting...' : 'Delete permanently'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
