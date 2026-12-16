export interface Service {
  id: string;
  name: string;
  durationMin: number;
  priceCents: number;
}

export interface Booking {
  id: string;
  startsAt: string;
  endsAt: string;
}

/** What the assistant can do with the clinic's calendar. Two implementations below. */
export interface Schedule {
  clinicName: string;
  timeZone: string;
  services: Service[];
  /** Free start times (ISO, UTC) for a service on a local date (YYYY-MM-DD). */
  freeSlots(serviceId: string, date: string): Promise<string[]>;
  /** Books one slot. Calling again with the same key must not create a second booking. */
  book(input: {
    serviceId: string;
    startsAt: string;
    customerName: string;
    customerPhone: string;
    idempotencyKey: string;
  }): Promise<Booking>;
}

export class SlotTakenError extends Error {
  constructor() {
    super("slot_taken");
  }
}
