import Link from "next/link";
import { DayframeBrand } from "@/components/brand/DayframeBrand";

export const metadata = { title: "Support · tocblocs" };

export default function SupportPage() {
  return (
    <main className="public-info">
      <Link href="/"><DayframeBrand /></Link>
      <h1>Support</h1>
      <h2>Signing in</h2>
      <p>Use your existing account on the same service. Staging has a separate sign-in. If you forgot your password, use the reset option on the <Link href="/login">login page</Link>.</p>
      <h2>Missing time on another device</h2>
      <p>Check that both devices are in the same workspace. Open the iPhone app while online and check Settings → Sync help. Keep the app installed while changes are pending.</p>
      <h2>Send beta feedback</h2>
      <p>Open TestFlight, choose the app and tap Send Beta Feedback. Include the build number and what happened. Remove names, locations and health information from screenshots.</p>
      <Link href="/privacy">Privacy</Link>
    </main>
  );
}
