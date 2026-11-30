import type { Person } from "../lib/drop/client";

// Who's in a drop right now: small initial avatars, colored per device.

const HUES = [250, 190, 330, 150, 30, 280, 210, 0];

function hueOf(id: string): number {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return HUES[h % HUES.length];
}

function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "?";
  return (words.length > 1 ? words[0][0] + words[1][0] : words[0].slice(0, 2)).toUpperCase();
}

export function Avatar({ person, size = 26 }: { person: Person; size?: number }) {
  return (
    <span
      className={`avatar ${person.me ? "is-me" : ""}`}
      style={{ width: size, height: size, fontSize: size * 0.4, ["--h" as string]: hueOf(person.id) }}
      aria-hidden
    >
      {size < 24 ? initials(person.name || "Someone").charAt(0) : initials(person.name || "Someone")}
    </span>
  );
}

/** Header chip: stacked avatars + "3 here"; names on hover. */
export function PeopleChip({ people, count }: { people: Person[]; count: number }) {
  const n = Math.max(count, people.length, 1);
  const names = people.map((p) => (p.me ? `${p.name || "You"} (you)` : p.name || "Someone")).join(", ");
  return (
    <span className="dp-chip people-chip" title={names ? `Here now: ${names}` : `${n} here`}>
      {people.length > 0 && (
        <span className="avatar-stack">
          {people.slice(0, 3).map((p) => (
            <Avatar key={p.id} person={p} size={20} />
          ))}
        </span>
      )}
      {n} here
    </span>
  );
}

/** The pairing card's list: everyone connected, you first. */
export function HereNow({ people }: { people: Person[] }) {
  if (!people.length) return null;
  const sorted = [...people].sort((a, b) => Number(b.me) - Number(a.me));
  return (
    <div className="here-now">
      <span className="here-now-title">
        <span className="here-dot" aria-hidden /> Here now · {people.length}
      </span>
      <ul>
        {sorted.map((p) => (
          <li key={p.id}>
            <Avatar person={p} />
            <span className="here-name">{p.name || "Someone"}</span>
            {p.me && <span className="here-tag">you</span>}
            {p.owner && !p.me && <span className="here-tag">started it</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}
