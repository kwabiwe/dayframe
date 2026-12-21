import { DayframeIcon } from "@/components/blocks/DayframeIcon";
import Link from "next/link";
import { ArrowRight, CheckCircle2, ShieldCheck } from "lucide-react";
import { DayframeBrand } from "@/components/brand/DayframeBrand";

const productPoints = [
  {
    glyph: "timer" as const,
    title: "Start a block quickly",
    body: "Type what you are doing, choose an activity, and keep the same calendar available on web and iPhone."
  },
  {
    glyph: "map-pin" as const,
    title: "Trusted places can suggest time",
    body: "Use location signals conservatively, with review before broad or uncertain activity becomes part of your day."
  },
  {
    glyph: "heart-pulse" as const,
    title: "Health summaries add context",
    body: "Bring sleep and workout summaries from iOS into the same personal productivity record."
  }
];

export function LandingPage() {
  return (
    <main className="landing-page">
      <nav className="landing-nav" aria-label="Public navigation">
        <Link href="/" className="landing-brand" aria-label="tocblocs home">
          <DayframeBrand decorative size="lg" />
        </Link>
        <div>
          <Link href="/login">Log in</Link>
          <Link className="landing-nav-primary" href="/signup">
            Use an invitation
          </Link>
        </div>
      </nav>

      <section className="landing-hero">
        <div className="landing-preview-scene" aria-hidden="true">
          <div className="landing-preview-topline">
            <span>Today</span>
            <strong>6h 40m</strong>
          </div>
          <div className="landing-preview-grid">
            <span>06:00</span>
            <span>09:00</span>
            <span>12:00</span>
            <span>15:00</span>
            <span>18:00</span>
          </div>
          <div className="landing-preview-block block-sleep">
            <strong>Sleep</strong>
            <span>Apple Health summary</span>
          </div>
          <div className="landing-preview-block block-focus">
            <strong>Deep work</strong>
            <span>Focus activity</span>
          </div>
          <div className="landing-preview-block block-walk">
            <strong>Walk</strong>
            <span>Workout summary</span>
          </div>
          <div className="landing-preview-block block-review">
            <strong>Asked in Calendar</strong>
            <span>Suggested from place</span>
          </div>
        </div>

        <div className="landing-hero-copy">
          <h1>Personal time tracking that understands the shape of your day.</h1>
          <p>
            tocblocs combines quick manual blocks with iOS location and Apple Health signals, then lets you review
            what should become part of your day.
          </p>
          <div className="landing-hero-actions">
            <Link className="landing-primary-action" href="/signup">
              Use an invitation
              <ArrowRight size={18} />
            </Link>
            <Link className="landing-secondary-action" href="/login">
              Log in
            </Link>
          </div>
        </div>
      </section>

      <section className="landing-feature-strip" aria-label="tocblocs features">
        {productPoints.map((point) => {
          return (
            <article key={point.title}>
              <DayframeIcon glyph={point.glyph} size={22} />
              <h2>{point.title}</h2>
              <p>{point.body}</p>
            </article>
          );
        })}
      </section>

      <section className="landing-assurance">
        <div>
          <ShieldCheck size={24} />
          <h2>Built for a private personal workspace</h2>
        </div>
        <ul>
          <li>
            <CheckCircle2 size={18} />
            Precise location history is workspace-scoped and designed to be deletable.
          </li>
          <li>
            <CheckCircle2 size={18} />
            Automatic blocks can stay suggestions until you accept them.
          </li>
          <li>
            <CheckCircle2 size={18} />
            Use the same account on the web and on your iPhone.
          </li>
        </ul>
      </section>

      <footer className="landing-footer">
        <span>tocblocs</span>
        <Link href="/privacy">Privacy</Link>
        <Link href="/support">Support</Link>
        <Link href="/login">Log in</Link>
      </footer>
    </main>
  );
}
