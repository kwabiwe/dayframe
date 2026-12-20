import Link from "next/link";
import { DayframeBrand } from "@/components/brand/DayframeBrand";

export const metadata = { title: "Privacy · tocblocs" };

export default function PrivacyPage() {
  return (
    <main className="public-info">
      <Link href="/"><DayframeBrand /></Link>
      <h1>Privacy</h1>
      <p>tocblocs stores your sign-in details, workspace, time blocks, activities, tags and settings so you can use them across devices. Supabase provides sign-in and database hosting. Vercel hosts the web app and API.</p>
      <h2>Optional iPhone features</h2>
      <p>Location can record visits to saved places in the background. Saved places include precise coordinates. If you enable automatic trips, motion helps identify journeys between known places. Visit and trip events sync to your workspace.</p>
      <p>If you allow Apple Health access, sleep and workout summaries sync to your workspace. You can change access in Health. Turning off a permission stops future access and leaves existing records in place.</p>
      <p>Notifications use a device token to deliver reminders. Offline changes can stay on your device until they sync.</p>
      <h2>Your choices</h2>
      <p>Change automatic tracking in Settings. You can edit or delete blocks in Calendar and export your data from the web app. Avoid including private activity or location details in feedback.</p>
      <Link href="/support">Get help</Link>
    </main>
  );
}
