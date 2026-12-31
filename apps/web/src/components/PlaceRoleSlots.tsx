"use client";

import { DayframeIcon } from "@/components/blocks/DayframeIcon";

import Link from "next/link";
import { useRef, useState } from "react";
import {
  distanceMeters,
  initialPreviousPlaceName,
  leavingRoleHolder,
  placeChoiceLabel,
  placeRoleLabel,
  placeRoleRequest,
  placeRoleSlots,
  type PlaceRole
} from "@dayframe/shared";
import type { PlaceRow } from "@/lib/queries";
import { clientFetch } from "@/lib/client-auth-fetch";
import { WEB_OWNER_HEADER } from "@/lib/web-owner";
import { Button, ModalDialog, SelectField, TextField } from "./ui/Primitives";

type Editing = {
  role: PlaceRole;
  targetId: string;
  previousPlaceName: string;
  /** Once the person types a name, choosing another place no longer replaces it. */
  renameTouched: boolean;
  /** "Replace the old place" (PRD D19 A10): archive the old holder when it is within 300 m. */
  replacePrevious: boolean;
  mode: "choose" | "clear";
};

const ROLE_GLYPHS = { home: "house", work: "briefcase" } as const;

/**
 * The two pinned Home and Work slots at the top of Places. A slot points at a saved place;
 * changing it moves only the role, so entries stay on the place they were recorded at.
 */
export function PlaceRoleSlots({
  owner,
  places,
  onChanged
}: {
  /** The account and workspace these places are from (`webOwnerKey`); a change here saves nowhere else. */
  owner: string;
  places: PlaceRow[];
  onChanged: (message: string) => void;
}) {
  const [editing, setEditing] = useState<Editing | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const savingRef = useRef(false);
  const slots = placeRoleSlots(places);
  const editingSlot = editing ? slots.find((slot) => slot.role === editing.role) ?? null : null;
  const targetId = editing?.mode === "clear" ? null : editing?.targetId || null;
  const holder = !editingSlot ? null : editing?.mode === "clear" ? editingSlot.place : leavingRoleHolder(editingSlot, targetId);
  const chosenPlace = targetId ? places.find((place) => place.id === targetId) ?? null : null;
  const chosenOtherRole = chosenPlace?.role && chosenPlace.role !== editing?.role ? chosenPlace.role : null;
  const roleLeavesHolder = Boolean(holder && (editing?.mode === "clear" || (targetId && targetId !== holder.id)));
  const holderPlace = holder ? places.find((place) => place.id === holder.id) ?? null : null;
  const holderIsNearby = Boolean(editing?.mode === "choose" && roleLeavesHolder && holderPlace && chosenPlace
    && typeof holderPlace.latitude === "number" && typeof holderPlace.longitude === "number"
    && typeof chosenPlace.latitude === "number" && typeof chosenPlace.longitude === "number"
    && distanceMeters(
      { latitude: holderPlace.latitude, longitude: holderPlace.longitude },
      { latitude: chosenPlace.latitude, longitude: chosenPlace.longitude }
    ) <= 300);

  function open(role: PlaceRole, mode: Editing["mode"]) {
    const slot = slots.find((candidate) => candidate.role === role);
    const current = slot?.place ?? null;
    setError(null);
    setEditing({
      role,
      mode,
      targetId: mode === "clear" ? "" : current?.id ?? "",
      previousPlaceName: slot
        ? initialPreviousPlaceName(role, mode === "clear" ? slot.place : leavingRoleHolder(slot, current?.id ?? null), mode === "clear" ? null : current)
        : "",
      renameTouched: false,
      replacePrevious: true
    });
  }

  async function save() {
    if (!editing || !editingSlot || savingRef.current) return;
    if (editing.mode === "choose" && !editing.targetId) {
      setError("Choose a saved place.");
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const response = await clientFetch("/api/places/role", {
        method: "PUT",
        headers: { "Content-Type": "application/json", [WEB_OWNER_HEADER]: owner },
        body: JSON.stringify({
          ...placeRoleRequest({
            role: editing.role,
            targetId,
            holder,
            previousPlaceName: editing.previousPlaceName
          }),
          ...(holderIsNearby && editing.replacePrevious ? { archivePrevious: true } : {})
        })
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(payload?.error ?? `Unable to update ${editingSlot.label}.`);
      }
      setEditing(null);
      onChanged(targetId ? `${editingSlot.label} updated.` : `${editingSlot.label} cleared.`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : `Unable to update ${editingSlot.label}.`);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <section className="places-list-section" aria-labelledby="place-roles-heading">
      <header>
        <div>
          <h2 id="place-roles-heading">Home and Work</h2>
          <p>Trips are named after these.</p>
        </div>
      </header>
      <div className="places-list">
        {slots.map((slot) => {
          return (
            <article className="place-list-row place-role-slot" key={slot.role}>
              <span className="place-list-icon"><DayframeIcon glyph={ROLE_GLYPHS[slot.role]} size={19} /></span>
              <div className="place-list-copy">
                <h3>{slot.label}</h3>
                <p>{slot.place ? slot.secondary ?? `${slot.place.radiusMeters}m radius` : "Not set"}</p>
              </div>
              <div className="place-list-actions">
                {slot.place ? (
                  <>
                    <button aria-label={`Change ${slot.label}`} className="df-rbtn df-rbtn--sm df-rbtn--ghost" onClick={() => open(slot.role, "choose")} type="button">
                      Change
                    </button>
                    <button aria-label={`Clear ${slot.label}`} className="df-rbtn df-rbtn--sm df-rbtn--ghost" onClick={() => open(slot.role, "clear")} type="button">
                      Clear
                    </button>
                  </>
                ) : places.length === 0 ? (
                  // Nothing saved to choose from yet: go straight to adding the place.
                  <Link className="df-rbtn df-rbtn--sm df-rbtn--ghost" href={`/places/new?role=${slot.role}`}>
                    Set {slot.label}
                  </Link>
                ) : (
                  <button className="df-rbtn df-rbtn--sm df-rbtn--ghost" onClick={() => open(slot.role, "choose")} type="button">
                    Set {slot.label}
                  </button>
                )}
              </div>
            </article>
          );
        })}
      </div>

      {editing && editingSlot ? (
        <ModalDialog
          busy={saving}
          title={editing.mode === "clear" ? `Clear ${editingSlot.label}?` : `Set ${editingSlot.label}`}
          description={editing.mode === "clear"
            ? `The place stays saved and keeps its blocks; it just stops being ${editingSlot.label}.`
            : `Choose the saved place that is your ${editingSlot.label.toLowerCase()}. Past blocks stay where they were recorded.`}
          footer={(
            <>
              <Button variant="ghost" disabled={saving} onClick={() => setEditing(null)}>Cancel</Button>
              <Button disabled={saving} variant={editing.mode === "clear" ? "danger" : "primary"} onClick={() => void save()}>
                {saving ? "Saving…" : editing.mode === "clear" ? "Clear" : "Save"}
              </Button>
            </>
          )}
          onClose={() => setEditing(null)}
        >
          <div className="place-role-dialog">
            {editing.mode === "choose" ? (
              <>
                <SelectField
                  id="place-role-target"
                  label={`${editingSlot.label} place`}
                  options={[
                    { value: "", label: "Choose a saved place" },
                    ...places.map((place) => ({ value: place.id, label: placeChoiceLabel(place) }))
                  ]}
                  value={editing.targetId}
                  onChange={(event) => {
                    const next = event.target.value;
                    const target = places.find((candidate) => candidate.id === next) ?? null;
                    setEditing((current) => current ? {
                      ...current,
                      targetId: next,
                      previousPlaceName: current.renameTouched
                        ? current.previousPlaceName
                        : initialPreviousPlaceName(current.role, editingSlot ? leavingRoleHolder(editingSlot, next || null) : null, target)
                    } : current);
                  }}
                />
                {chosenOtherRole ? (
                  <p className="place-role-note" role="note">
                    This place is your {placeRoleLabel(chosenOtherRole)}, so {placeRoleLabel(chosenOtherRole)} will be empty.
                  </p>
                ) : null}
                <Link className="place-role-new-link" href={`/places/new?role=${editing.role}`}>
                  Add a new place as {editingSlot.label}
                </Link>
              </>
            ) : null}
            {holder && roleLeavesHolder ? (
              <TextField
                id="place-role-previous-name"
                label={editing.mode === "clear" ? "Name for this place" : `Rename the old ${editingSlot.label.toLowerCase()}`}
                help="Its past blocks keep this name, so they don't read as an address. Leave it blank to keep the current name."
                maxLength={120}
                value={editing.previousPlaceName}
                onChange={(event) => {
                  const previousPlaceName = event.target.value;
                  setEditing((current) => current ? { ...current, previousPlaceName, renameTouched: true } : current);
                }}
              />
            ) : null}
            {holderIsNearby ? (
              <label className="place-suggestion-toggle">
                <span>
                  <strong>Replace the old place</strong>
                  <small id="place-role-replace-help">
                    The old {editingSlot.label.toLowerCase()} is within 300 m of this place, so their circles would overlap. Archive it: past blocks keep its name, and you can restore it from Places.
                  </small>
                </span>
                <input
                  aria-describedby="place-role-replace-help"
                  aria-label="Replace the old place"
                  checked={editing.replacePrevious}
                  role="switch"
                  type="checkbox"
                  onChange={(event) => {
                    const replacePrevious = event.target.checked;
                    setEditing((current) => current ? { ...current, replacePrevious } : current);
                  }}
                />
              </label>
            ) : null}
            {error ? <p className="place-editor-status is-error" role="alert">{error}</p> : null}
          </div>
        </ModalDialog>
      ) : null}
    </section>
  );
}
