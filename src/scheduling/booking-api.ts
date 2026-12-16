import { type Booking, type Schedule, type Service, SlotTakenError } from "./schedule.ts";

interface Catalog {
  name: string;
  timezone: string;
  services: Service[];
  staff: { id: string; name: string }[];
}

/**
 * The real calendar: the public routes of tenant-booking-api (a separate repo), which keeps
 * double booking out at the database level. This client picks the first professional with a
 * free slot, so the customer chooses a time, not a person.
 */
export class BookingApiSchedule implements Schedule {
  private readonly base: string;
  private readonly catalog: Catalog;

  private constructor(base: string, catalog: Catalog) {
    this.base = base;
    this.catalog = catalog;
  }

  static async connect(apiUrl: string, slug: string) {
    const base = `${apiUrl.replace(/\/$/, "")}/public/${encodeURIComponent(slug)}`;
    const res = await fetch(base);
    if (!res.ok) throw new Error(`booking API catalog failed: ${res.status}`);
    return new BookingApiSchedule(base, (await res.json()) as Catalog);
  }

  get clinicName() {
    return this.catalog.name;
  }
  get timeZone() {
    return this.catalog.timezone;
  }
  get services() {
    return this.catalog.services;
  }

  private async slotsByStaff(serviceId: string, date: string) {
    const lists = await Promise.all(
      this.catalog.staff.map(async (s) => {
        const q = new URLSearchParams({ serviceId, staffId: s.id, date });
        const res = await fetch(`${this.base}/slots?${q}`);
        if (!res.ok) throw new Error(`booking API slots failed: ${res.status}`);
        const body = (await res.json()) as string[] | { slots: string[] };
        return { staffId: s.id, slots: (Array.isArray(body) ? body : body.slots).map((t) => new Date(t).toISOString()) };
      }),
    );
    return lists;
  }

  async freeSlots(serviceId: string, date: string) {
    const all = new Set((await this.slotsByStaff(serviceId, date)).flatMap((l) => l.slots));
    return [...all].sort();
  }

  async book(input: {
    serviceId: string;
    startsAt: string;
    customerName: string;
    customerPhone: string;
    idempotencyKey: string;
  }): Promise<Booking> {
    const at = new Date(input.startsAt).toISOString();
    const date = new Intl.DateTimeFormat("en-CA", { timeZone: this.timeZone }).format(new Date(at));
    const staff = (await this.slotsByStaff(input.serviceId, date)).find((l) => l.slots.includes(at));
    if (!staff) throw new SlotTakenError();
    const res = await fetch(`${this.base}/bookings`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": input.idempotencyKey },
      body: JSON.stringify({
        serviceId: input.serviceId,
        staffId: staff.staffId,
        startsAt: at,
        customerName: input.customerName,
        customerPhone: input.customerPhone,
      }),
    });
    if (res.status === 409) throw new SlotTakenError();
    if (!res.ok) throw new Error(`booking API failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as Booking;
  }
}
