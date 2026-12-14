// Helpers to fetch a GHL contact strictly by core contact.phone (HK-friendly normalization)
// and to read the custom field {{ contact.zoom_display_name }} as the display name.

type Json = Record<string, unknown>;

export interface GhlCustomKV {
  id: string;
  value: unknown;
}
export interface GhlContact {
  id: string;
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
  phone?: string | null;
  customField?: GhlCustomKV[];
  customFields?: GhlCustomKV[];
  tags?: string[];
  [k: string]: unknown;
}
interface ContactsShape {
  contacts?: GhlContact[];
  items?: GhlContact[];
  data?: GhlContact[];
  [k: string]: unknown;
}

function normalizeToE164HK(input: string): string {
  let s = (input || "").trim();
  if (!s) return s;
  if (s.startsWith("00")) s = `+${s.slice(2)}`;
  if (s.startsWith("+")) return s.replace(/[^\d+]/g, "");
  const digits = s.replace(/\D/g, "");
  if (!digits) return s;
  if (/^\d{8}$/.test(digits)) return `+852${digits}`;
  if (/^852\d{8}$/.test(digits)) return `+${digits}`;
  return `+${digits}`;
}

function unique<T>(arr: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const v of arr) {
    const k = JSON.stringify(v);
    if (!seen.has(k)) { seen.add(k); out.push(v); }
  }
  return out;
}

function buildPhoneSearchVariants(raw: string): string[] {
  const e164 = normalizeToE164HK(raw);
  const digits = raw.replace(/\D/g, "");
  const cands: string[] = [e164];
  if (e164.startsWith("+")) cands.push(e164.slice(1));
  if (digits) cands.push(digits);

  let local8 = "";
  if (/^\d{8}$/.test(digits)) local8 = digits;
  else if (/^852\d{8}$/.test(digits)) local8 = digits.slice(3);

  if (local8) {
    cands.push(local8);
    cands.push(`852${local8}`);
    cands.push(`+852${local8}`);
    cands.push(local8.slice(0, 4) + " " + local8.slice(4));
  }
  return unique(cands).filter(Boolean);
}

async function findByCorePhoneStrict(targetRaw: string): Promise<GhlContact | null> {
  const normalizedTarget = normalizeToE164HK(targetRaw);
  if (!normalizedTarget) return null;

  const token = process.env.GHL_PIT_TOKEN_CONTACTS;
  if (!token) return null;

  const queries = buildPhoneSearchVariants(targetRaw);
  const locationId = process.env.GHL_LOCATION_ID;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    Version: "2021-07-28",
  };

  for (const q of queries) {
    try {
      const url = `https://services.leadconnectorhq.com/contacts/?locationId=${locationId}&query=${encodeURIComponent(q)}&limit=20`;
      const r = await fetch(url, { headers });
      if (!r.ok) continue;
      const data = await r.json();
      const arr = data.contacts || [];

      for (const c of arr) {
        const phone = typeof c.phone === "string" ? c.phone : "";
        const norm = phone ? normalizeToE164HK(phone) : "";
        if (norm && norm === normalizedTarget) return c;
      }
    } catch {}
  }
  return null;
}

export async function findContactByPhone(phoneRaw: string): Promise<GhlContact | null> {
  if (!phoneRaw || !phoneRaw.trim()) return null;
  try { return await findByCorePhoneStrict(phoneRaw.trim()); } catch { return null; }
}

const cfKeyToIdCache = new Map<string, string | null>();

export async function getCustomFieldIdByKey(fieldKey: string): Promise<string | null> {
  if (cfKeyToIdCache.has(fieldKey)) return cfKeyToIdCache.get(fieldKey)!;

  const token = process.env.GHL_PIT_TOKEN_CONTACTS;
  if (!token) return null;

  const locationId = process.env.GHL_LOCATION_ID;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    Version: "2021-07-28",
  };

  try {
    const url = `https://services.leadconnectorhq.com/locations/${locationId}/customFields`;
    const r = await fetch(url, { headers });
    if (!r.ok) return null;
    const data = await r.json();
    const arr = data.customFields || data.fields || [];
    for (const f of arr) {
      const key = (f.fieldKey || f.name || "").toString();
      if (key === fieldKey || key === fieldKey.replace("contact.", "")) {
        const id = f.id || null;
        cfKeyToIdCache.set(fieldKey, id);
        return id;
      }
    }
  } catch {}
  cfKeyToIdCache.set(fieldKey, null);
  return null;
}

function valueToString(val: unknown): string {
  if (val == null) return "";
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  if (Array.isArray(val)) return val.map(valueToString).join(" ");
  if (typeof val === "object") {
    const obj = val as Record<string, unknown>;
    for (const key of ["label", "value", "name", "title"]) {
      if (typeof obj[key] === "string") return String(obj[key]);
    }
    try { return JSON.stringify(val); } catch { return ""; }
  }
  return "";
}

export async function extractZoomDisplayName(contact: GhlContact): Promise<string | null> {
  const key = "contact.zoom_display_name";
  const id = await getCustomFieldIdByKey(key);
  const bags: (GhlCustomKV[] | undefined)[] = [contact.customField, contact.customFields];

  if (id) {
    for (const arr of bags) {
      if (!Array.isArray(arr)) continue;
      for (const cf of arr) {
        if (cf?.id === id) {
          const v = valueToString(cf.value).trim();
          if (v) return v;
        }
      }
    }
  }
  return null;
}

export async function updateContactCustomField(contactId: string, fieldKey: string, value: string | number): Promise<boolean> {
  const token = process.env.GHL_PIT_TOKEN_CONTACTS;
  if (!token) return false;
  const fieldId = await getCustomFieldIdByKey(fieldKey);
  if (!fieldId) return false;

  // 使用新 API 推薦的格式
  const body = {
    customFields: [
      {
        id: fieldId,
        field_value: String(value)
      }
    ]
  };

  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json",
    Version: "2021-07-28",
  };

  try {
    const r = await fetch(`https://services.leadconnectorhq.com/contacts/${contactId}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(body),
    });
    return r.ok;
  } catch {
    return false;
  }
}

export async function findContactsByCustomPhone(fieldKey: string, phoneRaw: string): Promise<GhlContact[]> {
  const target = normalizeToE164HK(phoneRaw);
  if (!target) return [];
  const fieldId = await getCustomFieldIdByKey(fieldKey);
  if (!fieldId) return [];

  const token = process.env.GHL_PIT_TOKEN_CONTACTS;
  if (!token) return [];
  const locationId = process.env.GHL_LOCATION_ID;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    Version: "2021-07-28",
  };

  const found: GhlContact[] = [];
  const queries = buildPhoneSearchVariants(phoneRaw);
  for (const q of queries) {
    try {
      const url = `https://services.leadconnectorhq.com/contacts/?locationId=${locationId}&query=${encodeURIComponent(q)}&limit=50`;
      const r = await fetch(url, { headers });
      if (!r.ok) continue;
      const data = await r.json();
      const arr = data.contacts || [];
      for (const c of arr) {
        const fields = (c.customField || c.customFields || []) as GhlCustomKV[];
        const hit = fields.find(f => f.id === fieldId);
        const val = hit ? normalizeToE164HK(String(hit.value || "")) : "";
        if (val && val === target) found.push(c);
      }
    } catch {}
  }
  const map = new Map<string, GhlContact>();
  for (const c of found) if (c.id) map.set(c.id, c);
  return [...map.values()];
}

export async function getContactsByTag(tag: string): Promise<GhlContact[]> {
  const token = process.env.GHL_PIT_TOKEN_CONTACTS;
  if (!token) return [];
  const locationId = process.env.GHL_LOCATION_ID;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    Version: "2021-07-28",
  };

  const all: GhlContact[] = [];
  let startAfterId = "";
  for (let i = 0; i < 20; i++) {
    try {
      let url = `https://services.leadconnectorhq.com/contacts/?locationId=${locationId}&query=${encodeURIComponent(tag)}&limit=100`;
      if (startAfterId) url += `&startAfterId=${startAfterId}`;
      const r = await fetch(url, { headers });
      if (!r.ok) break;
      const data = await r.json();
      const arr = data.contacts || [];
      const filtered = arr.filter((c: any) => {
        const tags = (c.tags || []).map((t: string) => String(t).toLowerCase());
        return tags.includes(tag.toLowerCase());
      });
      all.push(...filtered);
      if (arr.length < 100) break;
      startAfterId = arr[arr.length - 1]?.id || "";
    } catch {
      break;
    }
  }
  const map = new Map<string, GhlContact>();
  for (const c of all) if (c.id) map.set(c.id, c);
  return [...map.values()];
}

export async function getContactCustomFieldValue(contactId: string, fieldKey: string): Promise<string> {
  const token = process.env.GHL_PIT_TOKEN_CONTACTS;
  if (!token) return "";
  const fieldId = await getCustomFieldIdByKey(fieldKey);
  if (!fieldId) return "";

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    Version: "2021-07-28",
  };

  try {
    const r = await fetch(`https://services.leadconnectorhq.com/contacts/${contactId}`, { headers });
    if (!r.ok) return "";
    const data = await r.json();
    const contact = data.contact || data;
    const fields = (contact.customField || contact.customFields || []) as Array<{ id?: string; value?: unknown }>;
    const hit = fields.find(f => f.id === fieldId);
    return String(hit?.value ?? "");
  } catch {
    return "";
  }
}

export async function getLocationCustomValues(): Promise<Record<string, string>> {
  const token = process.env.GHL_PIT_TOKEN;
  const locationId = process.env.GHL_LOCATION_ID;
  if (!token || !locationId) return {};

  const result: Record<string, string> = {};
  const url = `https://services.leadconnectorhq.com/locations/${locationId}/customValues`;

  try {
    const r = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        Version: "2023-02-21",
      },
    });
    if (!r.ok) return result;

    const data = await r.json();
    const arr = data.customValues || [];
    for (const item of arr) {
      const key = String(item.name || "").trim();
      const val = String(item.value || "").trim();
      if (key) result[key] = val;
    }
  } catch {}
  return result;
}

export async function getFullContactById(contactId: string): Promise<GhlContact | null> {
  const token = process.env.GHL_PIT_TOKEN_CONTACTS;
  if (!token) return null;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    Version: "2021-07-28",
  };
  try {
    const r = await fetch(`https://services.leadconnectorhq.com/contacts/${contactId}`, { headers });
    if (!r.ok) return null;
    const data = await r.json();
    return data.contact || data;
  } catch {
    return null;
  }
}
