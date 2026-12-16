import { randomUUID } from "node:crypto";
import { type Booking, type Schedule, type Service, SlotTakenError } from "./schedule.ts";

const SERVICES: Service[] = [
  { id: "fisio", name: "Fisioterapia", durationMin: 50, priceCents: 18000 },
  { id: "pilates", name: "Pilates individual", durationMin: 55, priceCents: 15000 },
  { id: "avaliacao", name: "Avaliação inicial", durationMin: 40, priceCents: 12000 },
];

/**
 * A fictional clinic in São Paulo time (UTC-3, no DST since 2019): Monday to Friday 08:00 to
 * 18:00, Saturday 08:00 to 12:00, one start every hour. Bookings live in memory.
 */
export class MockSchedule implements Schedule {
  clinicName = "Clínica Aurora";
  timeZone = "America/Sao_Paulo";
  services = SERVICES;
  private readonly taken = new Map<string, Booking>(); // key: startsAt
  private readonly byKey = new Map<string, Booking>();

  private readonly now: () => Date;

  constructor(now: () => Date = () => new Date()) {
    this.now = now;
  }

  async freeSlots(serviceId: string, date: string): Promise<string[]> {
    if (!this.services.some((s) => s.id === serviceId)) throw new Error("unknown_service");
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    const close = weekday === 0 ? 0 : weekday === 6 ? 12 : 18;
    const out: string[] = [];
    for (let h = 8; h < close; h++) {
      const at = new Date(`${date}T${String(h).padStart(2, "0")}:00:00-03:00`);
      if (at <= this.now() || this.taken.has(at.toISOString())) continue;
      out.push(at.toISOString());
    }
    return out;
  }

  async book(input: { serviceId: string; startsAt: string; idempotencyKey: string }): Promise<Booking> {
    const replay = this.byKey.get(input.idempotencyKey);
    if (replay) return replay;
    const start = new Date(input.startsAt);
    const date = new Intl.DateTimeFormat("en-CA", { timeZone: this.timeZone }).format(start);
    if (!(await this.freeSlots(input.serviceId, date)).includes(start.toISOString())) throw new SlotTakenError();
    const duration = this.services.find((s) => s.id === input.serviceId)!.durationMin;
    const booking = {
      id: randomUUID(),
      startsAt: start.toISOString(),
      endsAt: new Date(start.getTime() + duration * 60_000).toISOString(),
    };
    this.taken.set(booking.startsAt, booking);
    this.byKey.set(input.idempotencyKey, booking);
    return booking;
  }
}
