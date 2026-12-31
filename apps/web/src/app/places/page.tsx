import { LibraryHead } from "@/components/library/LibraryHead";
import { PlacesManager } from "@/components/PlacesManager";
import { resolvePageSession } from "@/lib/auth/server";
import { getArchivedPlaces, getLearnedPlaces, getPlaces, getPlaceVisitStats } from "@/lib/queries";
import { webOwnerKey } from "@/lib/web-owner";
import { getViewerTimeZoneIfSent } from "@/lib/viewer-time-zone-server";

export const dynamic = "force-dynamic";

export default async function PlacesPage() {
  const session = await resolvePageSession();
  const timeZone = await getViewerTimeZoneIfSent();
  const now = new Date();
  const [places, learnedPlaces, archivedPlaces, visits] = await Promise.all([
    getPlaces(session),
    getLearnedPlaces(session),
    getArchivedPlaces(session),
    getPlaceVisitStats(session, now)
  ]);

  return (
    <div className="df-library">
      <LibraryHead current="/places" />
      <PlacesManager
        key={webOwnerKey(session)}
        owner={webOwnerKey(session)}
        archivedPlaces={archivedPlaces}
        learnedPlaces={learnedPlaces}
        now={now.toISOString()}
        places={places}
        timeZone={timeZone}
        visits={visits}
      />
    </div>
  );
}
