export type MealWindowId = 'breakfast' | 'lunch' | 'snacks' | 'dinner' | 'late-night';

export interface MealWindowContext {
  window: MealWindowId;
  label: string;
  suggestion: string;
  hour: number;
}

export interface WeatherContext {
  city: string;
  temperatureC: number;
  condition: string;
  suggestion: string;
}

export interface SuggestionContext {
  mealWindow: MealWindowContext;
  weather: WeatherContext | null;
}

const WEATHER_CACHE_TTL_MS = 15 * 60 * 1000;
const weatherCache = new Map<string, { value: WeatherContext; expiresAt: number }>();

const IST_HOUR_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Kolkata',
  hour: 'numeric',
  hour12: false
});

export function getMealWindow(date: Date = new Date()): MealWindowContext {
  const hour = Number(IST_HOUR_FORMATTER.format(date)) % 24;
  if (hour >= 5 && hour < 11) {
    return {
      window: 'breakfast',
      label: 'Breakfast',
      suggestion: 'Warm south Indian tiffin, poha, or light egg dishes fit the morning.',
      hour
    };
  }
  if (hour >= 11 && hour < 16) {
    return {
      window: 'lunch',
      label: 'Lunch',
      suggestion: 'Hearty thalis, bowls, biryani, or quick lunch combos work well right now.',
      hour
    };
  }
  if (hour >= 16 && hour < 19) {
    return {
      window: 'snacks',
      label: 'Evening snacks',
      suggestion: 'Crisp street food, rolls, chaat, or light bites pair well with evening tea.',
      hour
    };
  }
  if (hour >= 19 && hour < 23) {
    return {
      window: 'dinner',
      label: 'Dinner',
      suggestion: 'Comforting curries, breads, noodles, or balanced light dinners suit tonight.',
      hour
    };
  }
  return {
    window: 'late-night',
    label: 'Late night',
    suggestion: 'Fast-prep rolls, desserts, or comforting bowls work best late at night.',
    hour
  };
}

function describeWmoCode(code: number): { condition: string; suggestion: string } {
  if (code >= 51 && code <= 82) {
    return {
      condition: 'rainy',
      suggestion: 'Hot soups, pakoras, spicy curries, or warm biryani fit rainy weather.'
    };
  }
  if (code >= 95) {
    return {
      condition: 'stormy',
      suggestion: 'Order comforting hot food early in case rain slows delivery.'
    };
  }
  if (code === 0 || code === 1) {
    return {
      condition: 'clear',
      suggestion: 'Fresh bowls, salads, chilled desserts, or classics all work great.'
    };
  }
  return {
    condition: 'cloudy',
    suggestion: 'Warm starters, grilled plates, or light comfort food fit cloudy weather.'
  };
}

export async function getWeatherCue(
  city: string,
  lat: number,
  lng: number,
  options: { fetchWeather?: boolean } = {}
): Promise<WeatherContext | null> {
  const allowFetch =
    options.fetchWeather ?? process.env.ENABLE_WEATHER_FETCH !== 'false';
  if (!allowFetch) return null;

  const key = city.trim().toLowerCase();
  const cached = weatherCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(
      lat
    )}&longitude=${encodeURIComponent(lng)}&current=temperature_2m,weather_code`;
    const res = await fetch(url, { signal: AbortSignal.timeout(2_500) });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      current?: { temperature_2m?: number; weather_code?: number };
    };
    const temp = data.current?.temperature_2m;
    const code = data.current?.weather_code;
    if (typeof temp !== 'number' || typeof code !== 'number') return null;
    const described = describeWmoCode(code);
    const value: WeatherContext = {
      city,
      temperatureC: Math.round(temp),
      condition: described.condition,
      suggestion: described.suggestion
    };
    weatherCache.set(key, { value, expiresAt: Date.now() + WEATHER_CACHE_TTL_MS });
    return value;
  } catch {
    return null;
  }
}

export function buildContextCuePrompt(context: SuggestionContext): string {
  const parts = [`Time window: ${context.mealWindow.label} (${context.mealWindow.suggestion})`];
  if (context.weather) {
    parts.push(
      `Weather in ${context.weather.city}: ${context.weather.temperatureC}°C, ${context.weather.condition} (${context.weather.suggestion})`
    );
  }
  return parts.join(' | ');
}
