<script lang="ts">
    import { currentTerm, schedules } from "$lib/changeme";
    import duck from "$lib/img/duck.gif";
    import {
        fetchRawCourseData,
        fetchUserSchedules,
        populatePools
    } from "$lib/scripts/ReCal+/fetchDb";
    import {
        currentSchedule,
        ready,
        retop,
        searchCourseData,
        searchSettings
    } from "$lib/stores/recal";
    import type { SupabaseClient } from "@supabase/supabase-js";

    import { ACTIVE_TERMS } from "$lib/changeme";
    import { SCHEDULE_CAP } from "$lib/constants";
    import { modalStore } from "$lib/stores/modal";
    import { savedCourses } from "$lib/stores/rpool";
    import {
        calColors,
        getStyles,
        isMobile,
        showCal
    } from "$lib/stores/styles";
    import { toastStore } from "$lib/stores/toast";
    import {
        stellicConflictPrompt,
        stellicExportResult,
        type StellicConflict,
        type StellicExportResult,
        type StellicPrereqQuestion
    } from "$lib/stores/stellic";
    import { scheduleCourseMeta } from "$lib/stores/recal";
    import { sectionData, type SectionData } from "$lib/stores/rsections";
    import { valueToDays } from "$lib/scripts/convert";
    import confetti from "canvas-confetti";
    import { getContext, onMount } from "svelte";
    import Loader from "../ui/Loader.svelte";
    import { scheduleEventMap } from "$lib/stores/events";
    import { dndzone } from "svelte-dnd-action";
    import { flip } from "svelte/animate";

    const supabase = getContext("supabase") as SupabaseClient;
    const flipDurationMs = 200;

    // Change the current term
    const handleTermChange = async (term: number) => {
        $ready = false;
        currentTerm.set(term);
        await fetchRawCourseData(supabase, term);
        await fetchUserSchedules(supabase, term);

        const secondaryPromises: Promise<unknown>[] = [
            populatePools(supabase, term),
            scheduleEventMap.loadTerm(supabase, term)
        ];
        await Promise.all(secondaryPromises);

        if ($schedules[term].length > 0 && term === $currentTerm) {
            // Use handleScheduleChange instead of just setting currentSchedule
            // This ensures searchCourseData is properly filtered for the current schedule
            handleScheduleChange($schedules[term][0].id);
        }

        $ready = true;
    };

    // Change the current schedule
    const handleScheduleChange = (scheduleId: number) => {
        currentSchedule.set(scheduleId);
        searchCourseData.reset($currentTerm);

        let courses = [...$savedCourses[scheduleId]];
        searchCourseData.remove($currentTerm, courses);
    };

    // Add a new schedule if user has less than 10 schedules
    const handleAddSchedule = () => {
        // Check if user has more than 10 schedules (max)
        if ($schedules[$currentTerm].length >= SCHEDULE_CAP) {
            toastStore.add("error", "Maximum number of schedules reached");
            return;
        }

        modalStore.push("addSchedule");
    };

    // Drag-and-drop handlers for schedule reordering
    function handleDndConsider(e: CustomEvent) {
        schedules.update(s => {
            s[$currentTerm] = e.detail.items;
            return s;
        });
    }

    async function handleDndFinalize(e: CustomEvent) {
        schedules.update(s => {
            s[$currentTerm] = e.detail.items;
            return s;
        });
        await persistScheduleOrder();

        // Re-sync searchCourseData with current schedule after reorder
        handleScheduleChange($currentSchedule);
    }

    async function persistScheduleOrder() {
        const termSchedules = $schedules[$currentTerm];
        for (let i = 0; i < termSchedules.length; i++) {
            const { error } = await supabase
                .from("schedules")
                .update({ display_order: i })
                .eq("id", termSchedules[i].id);

            if (error) {
                toastStore.add("error", "Failed to save schedule order");
                console.error("Error updating order:", error);
                return;
            }
        }
    }

    // Confetti animation
    const invokeFun = () => {
        const count = 200;
        const defaults = {
            origin: { y: 0.7 }
        };

        function fire(particleRatio: number, opts: object) {
            confetti({
                ...defaults,
                ...opts,
                particleCount: Math.floor(count * particleRatio)
            });
        }

        fire(0.25, {
            spread: 26,
            startVelocity: 55
        });
        fire(0.2, {
            spread: 60
        });
        fire(0.35, {
            spread: 100,
            decay: 0.91,
            scalar: 0.8
        });
        fire(0.1, {
            spread: 120,
            startVelocity: 25,
            decay: 0.92,
            scalar: 1.2
        });
        fire(0.1, {
            spread: 120,
            startVelocity: 45
        });
    };

    // Handle theme changes (reference $calColors to establish reactive dependency)
    let cssVarStyles = $derived.by(() => {
        $calColors; // track dependency
        return getStyles("0");
    });
    let eventStyles = $derived.by(() => {
        $calColors; // track dependency
        return getStyles("6");
    });

    // * Export the current schedule to the student's Stellic plan
    // No Stellic session yet: sign in with Princeton (CAS + Duo), then come back
    // with ?stellicExport=1 so the export continues on the same schedule.
    const STELLIC_LOGIN_PATH = "/stellic/login";
    let exportingToStellic = $state(false);

    // The login page reloads Junction, which opens the term's first schedule.
    // Remember which schedule the student clicked Export on, and go back to it.
    const PENDING_EXPORT_KEY = "stellicPendingExport";

    onMount(() => {
        const url = new URL(window.location.href);
        if (url.searchParams.get("stellicExport") !== "1") return;
        url.searchParams.delete("stellicExport");
        history.replaceState(history.state, "", url);

        let pending: { term: number; scheduleId: number } | null = null;
        try {
            pending = JSON.parse(
                sessionStorage.getItem(PENDING_EXPORT_KEY) ?? "null"
            );
            sessionStorage.removeItem(PENDING_EXPORT_KEY);
        } catch {
            pending = null;
        }
        if (!pending) {
            toastStore.add(
                "info",
                "Signed in to Stellic. Click Export to Stellic again.",
                6
            );
            return;
        }
        const target = pending;

        // Wait for Junction to finish loading, open the right term and
        // schedule, then export it. Never export a different schedule.
        const startedAt = Date.now();
        let switchedTerm = false;
        const timer = setInterval(async () => {
            if (Date.now() - startedAt > 15000) {
                clearInterval(timer);
                toastStore.add(
                    "info",
                    "Signed in to Stellic. Open your schedule and click Export to Stellic again.",
                    6
                );
                return;
            }
            if (!$ready) return;
            if ($currentTerm !== target.term) {
                if (!switchedTerm) {
                    switchedTerm = true;
                    await handleTermChange(target.term);
                }
                return;
            }
            const exists = ($schedules[target.term] ?? []).some(
                x => x.id === target.scheduleId
            );
            if (!exists) return;
            if ($currentSchedule !== target.scheduleId) {
                handleScheduleChange(target.scheduleId);
                return;
            }
            if (($savedCourses[target.scheduleId] ?? []).length === 0) return;
            clearInterval(timer);
            handleStellicExport();
        }, 250);
        return () => clearInterval(timer);
    });

    /** Junction's chosen sections for one course, with meeting times for the conflict check. */
    const junctionSections = (courseId: number) => {
        const meta = $scheduleCourseMeta[$currentSchedule]?.[courseId];
        const rows: SectionData[] =
            $sectionData[$currentTerm]?.[courseId] ?? [];
        if (!meta) return [];

        const out: {
            name: string;
            meetings: { days: string[]; start: number; end: number }[];
        }[] = [];
        for (const [category, chosen] of Object.entries(meta.confirms)) {
            // Older schedules store the section id instead of its title.
            const picked = rows.filter(r =>
                typeof chosen === "number"
                    ? r.id === chosen
                    : r.category === category && r.title === chosen
            );
            if (!picked.length) continue;
            out.push({
                name: picked[0].title,
                meetings: picked
                    .filter(
                        r =>
                            r.days &&
                            r.start_time !== null &&
                            r.end_time !== null &&
                            r.end_time > r.start_time
                    )
                    .map(r => ({
                        days: valueToDays(r.days).map(d => WEEKDAYS[d - 1]),
                        // Junction stores times as (hours - 8) * 6 + minutes / 10.
                        start: Math.round((r.start_time + 48) * 10),
                        end: Math.round((r.end_time + 48) * 10)
                    }))
            });
        }
        return out;
    };
    const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday"];

    /** Ask a Yes/No popup for each item in turn; null if the student closes one. */
    async function askEach<T>(
        items: T[],
        prompt: (
            item: T
        ) =>
            | { kind: "conflict"; conflict: StellicConflict }
            | { kind: "prereq"; question: StellicPrereqQuestion }
    ): Promise<boolean[] | null> {
        const answers: boolean[] = [];
        for (let i = 0; i < items.length; i++) {
            const yes = await new Promise<boolean | null>(resolve => {
                let done = false;
                stellicConflictPrompt.set({
                    ...prompt(items[i]),
                    index: i,
                    total: items.length,
                    answer: v => {
                        if (done) return;
                        done = true;
                        resolve(v);
                    }
                });
                modalStore.push("stellicConflict");
            });
            if (yes === null) {
                stellicConflictPrompt.set(null);
                return null;
            }
            answers.push(yes);
        }
        stellicConflictPrompt.set(null);
        return answers;
    }

    /** Fold a follow-up export result into the first one. */
    const mergeResults = (
        a: StellicExportResult,
        b: StellicExportResult
    ): StellicExportResult => ({
        added: [...a.added, ...b.added],
        skipped: [...a.skipped, ...b.skipped],
        failed: [...a.failed, ...b.failed],
        prereqWarnings: [...a.prereqWarnings, ...b.prereqWarnings],
        replaced: [...a.replaced, ...b.replaced],
        keptExisting: [...a.keptExisting, ...b.keptExisting],
        sectionNotes: [...a.sectionNotes, ...b.sectionNotes],
        prereqQuestions: b.prereqQuestions,
        prereqDeclined: [...a.prereqDeclined, ...b.prereqDeclined],
        sessionExpired: a.sessionExpired || b.sessionExpired
    });

    const handleStellicExport = async () => {
        if (exportingToStellic) return;

        // Pin the term and schedule now. While a term is loading, the
        // schedule still belongs to the previous term; never mix them.
        const term = $currentTerm;
        const scheduleId = $currentSchedule;
        const belongs = ($schedules[term] ?? []).some(s => s.id === scheduleId);
        if (!$ready || !belongs) {
            toastStore.add(
                "info",
                "This term is still loading. Try again in a moment.",
                4
            );
            return;
        }
        const scheduleCourses = $savedCourses[scheduleId] ?? [];
        if (scheduleCourses.length === 0) {
            toastStore.add("warning", "This schedule has no courses to export");
            return;
        }

        exportingToStellic = true;
        try {
            const courses = scheduleCourses.map(c => ({
                code: c.code,
                sections: junctionSections(c.id)
            }));
            let decisions: Record<string, "replace" | "skip"> = {};
            let prereqDecisions: Record<string, "add" | "skip"> = {};
            let only: string[] | undefined;
            let result: StellicExportResult | null = null;

            const send = async () => {
                const res = await fetch("/api/client/stellic/export", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        term,
                        courses,
                        decisions,
                        prereqDecisions,
                        only
                    })
                });
                let data = await res.json().catch(() => ({}));
                if (res.status !== 202) return { res, data };

                // Still running on the gateway: each poll waits a few seconds
                // there, so keep asking (up to 3 minutes).
                const jobId = encodeURIComponent(data.jobId);
                const giveUpAt = Date.now() + 3 * 60 * 1000;
                while (Date.now() < giveUpAt) {
                    const poll = await fetch(
                        `/api/client/stellic/export/${jobId}`
                    );
                    data = await poll.json().catch(() => ({}));
                    if (poll.status !== 202) return { res: poll, data };
                    await new Promise(r => setTimeout(r, 300));
                }
                return {
                    res: new Response(null, { status: 504 }),
                    data: {
                        error: "Stellic is taking too long. Check your plan in Stellic."
                    }
                };
            };

            // Rounds: conflicts are answered before anything is written.
            // Unmet prerequisites only show up when Stellic refuses a course,
            // so those are asked afterwards and only those courses resent.
            for (let round = 0; round < 6; round++) {
                const { res, data } = await send();

                if (res.status === 401 && data.needsLogin) {
                    if (result) {
                        // Signed out between rounds: keep what was done.
                        result.sessionExpired = true;
                        break;
                    }
                    try {
                        sessionStorage.setItem(
                            PENDING_EXPORT_KEY,
                            JSON.stringify({ term, scheduleId })
                        );
                    } catch {
                        // Without storage the student just clicks Export again.
                    }
                    const back =
                        window.location.pathname + window.location.search;
                    window.location.href = `${STELLIC_LOGIN_PATH}?returnTo=${encodeURIComponent(back)}`;
                    return;
                }
                if (!res.ok) {
                    if (result) {
                        result.failed.push(
                            ...(only ?? []).map(code => ({
                                code,
                                reason: data.error ?? "Export failed"
                            }))
                        );
                        break;
                    }
                    toastStore.add(
                        "error",
                        data.error ?? "Export to Stellic failed",
                        5
                    );
                    return;
                }

                if (data.needsDecision) {
                    const conflicts = data.conflicts as StellicConflict[];
                    exportingToStellic = false;
                    const answers = await askEach(conflicts, conflict => ({
                        kind: "conflict",
                        conflict
                    }));
                    if (!answers) {
                        toastStore.add(
                            "info",
                            result
                                ? "Stopped. Courses already added stay in Stellic."
                                : "Export cancelled. Nothing was changed in Stellic.",
                            5
                        );
                        if (!result) return;
                        break;
                    }
                    exportingToStellic = true;
                    conflicts.forEach((c, i) => {
                        decisions[c.id] = answers[i] ? "replace" : "skip";
                    });
                    continue;
                }

                const round_ = data as StellicExportResult;
                result = result ? mergeResults(result, round_) : round_;
                if (!round_.prereqQuestions.length || round_.sessionExpired)
                    break;

                // "COS 435 needs EGR 151. Add it anyway?"
                const questions = round_.prereqQuestions;
                exportingToStellic = false;
                const answers = await askEach(questions, question => ({
                    kind: "prereq",
                    question
                }));
                exportingToStellic = true;
                if (!answers) {
                    result.prereqDeclined.push(...questions.map(q => q.code));
                    break;
                }
                prereqDecisions = { ...prereqDecisions };
                questions.forEach((q, i) => {
                    prereqDecisions[q.code] = answers[i] ? "add" : "skip";
                });
                only = questions.map(q => q.code);
            }
            if (!result) return;
            result.prereqQuestions = [];

            // Anything the student should read opens a popup; a clean export
            // is just a toast.
            if (
                result.prereqWarnings.length ||
                result.failed.length ||
                result.replaced.length ||
                result.keptExisting.length ||
                result.sectionNotes.length ||
                result.prereqDeclined.length ||
                result.sessionExpired
            ) {
                stellicExportResult.set(result);
                modalStore.push("stellicExport");
            } else {
                const parts = [`Added ${result.added.length} to Stellic`];
                if (result.skipped.length)
                    parts.push(`${result.skipped.length} already there`);
                toastStore.add("success", parts.join(", "), 6);
            }
        } catch {
            toastStore.add("error", "Could not reach Stellic", 5);
        } finally {
            exportingToStellic = false;
        }
    };
</script>

<div
    style={cssVarStyles}
    id="parent"
    class="h-20 px-1 overflow-clip text-zinc-900
        dark:text-zinc-100 text-sm">
    <div class="justify-between flex">
        <div
            class="themed-panel
            flex gap-2 w-fit p-1 h-8 mb-1 rounded-sm">
            {#each Object.keys(ACTIVE_TERMS).map( x => parseInt(x) ) as activeTerm}
                <button
                    class="card
                {$currentTerm === activeTerm ? '' : 'termchoice'}"
                    class:selected={$currentTerm === activeTerm}
                    onclick={() => handleTermChange(activeTerm)}>
                    {#if $isMobile}
                        {ACTIVE_TERMS[activeTerm].mobile_name}
                    {:else}
                        {ACTIVE_TERMS[activeTerm].name}
                    {/if}
                </button>
            {/each}
        </div>

        <div class="flex gap-2">
            {#if $isMobile}
                <button
                    onclick={() => modalStore.push("manageEvents")}
                    style={eventStyles}
                    id="events"
                    class="h-6 w-20 rounded-sm duration-150
                    flex items-center justify-center">
                    <svg
                        xmlns="http://www.w3.org/2000/svg"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke-width="1.5"
                        stroke="currentColor"
                        class="h-5 w-5">
                        <path
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            d="M6.75 3v2.25M17.25 3v2.25M3 18.75V7.5a2.25 2.25 0 0 1 2.25-2.25h13.5A2.25 2.25 0 0 1 21 7.5v11.25m-18 0A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75m-18 0v-7.5A2.25 2.25 0 0 1 5.25 9h13.5A2.25 2.25 0 0 1 21 11.25v7.5m-9-6h.008v.008H12v-.008ZM12 15h.008v.008H12V15Zm0 2.25h.008v.008H12v-.008ZM9.75 15h.008v.008H9.75V15Zm0 2.25h.008v.008H9.75v-.008ZM7.5 15h.008v.008H7.5V15Zm0 2.25h.008v.008H7.5v-.008Zm6.75-4.5h.008v.008h-.008v-.008Zm0 2.25h.008v.008h-.008V15Zm0 2.25h.008v.008h-.008v-.008Zm2.25-4.5h.008v.008H16.5v-.008Zm0 2.25h.008v.008H16.5V15Z" />
                    </svg>
                    Events
                </button>
                <button
                    onclick={() => ($showCal = !$showCal)}
                    class="h-6 w-20 rounded-sm flex items-center
                    justify-center
                    border-2 border-zinc-200 dark:border-zinc-700
                    hover:bg-zinc-200 dark:hover:bg-zinc-700
                    active:bg-zinc-300 dark:active:bg-zinc-600
                     duration-150">
                    {#if $showCal}
                        ← List
                    {:else}
                        → Calendar
                    {/if}
                </button>
            {:else}
                <button
                    onclick={() => modalStore.push("manageEvents")}
                    style={eventStyles}
                    id="events"
                    class="h-8 w-36 rounded-sm duration-150
                    flex items-center justify-center gap-1">
                    <svg
                        xmlns="http://www.w3.org/2000/svg"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke-width="1.5"
                        stroke="currentColor"
                        class="h-5 w-5">
                        <path
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            d="M6.75 3v2.25M17.25 3v2.25M3 18.75V7.5a2.25 2.25 0 0 1 2.25-2.25h13.5A2.25 2.25 0 0 1 21 7.5v11.25m-18 0A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75m-18 0v-7.5A2.25 2.25 0 0 1 5.25 9h13.5A2.25 2.25 0 0 1 21 11.25v7.5m-9-6h.008v.008H12v-.008ZM12 15h.008v.008H12V15Zm0 2.25h.008v.008H12v-.008ZM9.75 15h.008v.008H9.75V15Zm0 2.25h.008v.008H9.75v-.008ZM7.5 15h.008v.008H7.5V15Zm0 2.25h.008v.008H7.5v-.008Zm6.75-4.5h.008v.008h-.008v-.008Zm0 2.25h.008v.008h-.008V15Zm0 2.25h.008v.008h-.008v-.008Zm2.25-4.5h.008v.008H16.5v-.008Zm0 2.25h.008v.008H16.5V15Z" />
                    </svg>
                    <span> Manage Events </span>
                </button>
            {/if}
        </div>
    </div>

    <div class="flex justify-between gap-2">
        <div class="w-auto min-w-0 overflow-x-auto overflow-y-hidden">
            <div
                class="themed-panel flex gap-2 w-fit
            p-1 h-8 font-normal rounded-sm">
                {#key $retop}
                    {#await fetchUserSchedules(supabase, $currentTerm)}
                        <Loader />
                    {:then}
                        <div
                            class="flex gap-2"
                            style={cssVarStyles}
                            use:dndzone={{
                                items: $schedules[$currentTerm],
                                flipDurationMs,
                                type: "schedule",
                                dropTargetStyle: {
                                    outline: "2px solid var(--bg)",
                                    borderRadius: "2px"
                                }
                            }}
                            onconsider={handleDndConsider}
                            onfinalize={handleDndFinalize}>
                            {#each $schedules[$currentTerm] as schedule (schedule.id)}
                                <button
                                    animate:flip={{ duration: flipDurationMs }}
                                    class="card {$currentSchedule ===
                                    schedule.id
                                        ? 'flex items-center gap-4'
                                        : 'termchoice'}"
                                    class:selected={$currentSchedule ===
                                        schedule.id}
                                    onclick={() =>
                                        $currentSchedule === schedule.id
                                            ? modalStore.push("editSchedule")
                                            : handleScheduleChange(
                                                  schedule.id
                                              )}>
                                    <span class="whitespace-nowrap"
                                        >{schedule.title}</span>
                                    {#if $currentSchedule === schedule.id}
                                        <svg
                                            xmlns="http://www.w3.org/2000/svg"
                                            fill="none"
                                            viewBox="0 0 24 24"
                                            stroke-width="1.5"
                                            stroke="currentColor"
                                            class="w-4 h-4 mr-2">
                                            <path
                                                stroke-linecap="round"
                                                stroke-linejoin="round"
                                                d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L6.832 19.82a4.5 4.5 0 01-1.897 1.13l-2.685.8.8-2.685a4.5 4.5 0 011.13-1.897L16.863 4.487zm0 0L19.5 7.125" />
                                        </svg>
                                    {/if}
                                </button>
                            {/each}
                        </div>
                        <button
                            class="card add-button"
                            onclick={() => {
                                handleAddSchedule();
                            }}>
                            <svg
                                xmlns="http://www.w3.org/2000/svg"
                                fill="none"
                                viewBox="0 0 24 24"
                                stroke-width="1.5"
                                stroke="currentColor"
                                class="h-5 w-5 dark:text-zinc-300 text-zinc-500">
                                <path
                                    stroke-linecap="round"
                                    stroke-linejoin="round"
                                    d="M12 4.5v15m7.5-7.5h-15" />
                            </svg>
                        </button>
                    {:catch}
                        <button
                            class="card add-button"
                            onclick={() => modalStore.push("addSchedule")}>
                            <svg
                                xmlns="http://www.w3.org/2000/svg"
                                fill="none"
                                viewBox="0 0 24 24"
                                stroke-width="1.5"
                                stroke="currentColor"
                                class="btn-icon">
                                <path
                                    stroke-linecap="round"
                                    stroke-linejoin="round"
                                    d="M12 4.5v15m7.5-7.5h-15" />
                            </svg>
                        </button>
                    {/await}
                {/key}
            </div>
        </div>
        {#if !$isMobile}
            <!-- Same look as Manage Events, sitting directly below it -->
            <button
                onclick={handleStellicExport}
                disabled={exportingToStellic}
                style={eventStyles}
                id="stellic-export"
                class="h-8 w-36 shrink-0 rounded-sm duration-150
            flex items-center justify-center gap-1
            disabled:opacity-60 disabled:cursor-wait">
                <svg
                    xmlns="http://www.w3.org/2000/svg"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke-width="1.5"
                    stroke="currentColor"
                    class="h-5 w-5">
                    <path
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5m-13.5-9L12 3m0 0 4.5 4.5M12 3v13.5" />
                </svg>
                <span>
                    {exportingToStellic ? "Exporting…" : "Export to Stellic"}
                </span>
            </button>
        {/if}
    </div>
    <!-- * Schedule Select -->

    {#if $searchSettings.style["Duck"]}
        <!-- https://en.m.wikipedia.org/wiki/File:Cartoon_steamer_duck_walking_animation.gif -->
        <div class="h-6 relative cursor-default ml-[-10%] w-[120%]">
            <button
                onclick={invokeFun}
                id="duck"
                class="w-12 h-12 absolute bottom-[6px] cursor-default">
                <img src={duck} alt="duck" />
            </button>
        </div>
    {/if}
</div>

<style lang="postcss">
    #events,
    #stellic-export {
        background-color: var(--bg);
        color: var(--text);
    }

    #events:hover,
    #stellic-export:hover:not(:disabled) {
        background-color: var(--bg-hover);
    }

    .card {
        @apply px-3 text-sm rounded-sm cursor-grab;
    }

    .card:active {
        @apply cursor-grabbing;
    }

    .termchoice:hover {
        @apply bg-zinc-200 duration-150;
    }

    :global(.dark) .termchoice:hover {
        @apply bg-zinc-700;
    }

    .add-button:hover {
        background-color: var(--bg);
        color: var(--text);
        transition-duration: 150ms;
    }

    .add-button:hover svg {
        @apply text-current;
    }

    .selected {
        background-color: var(--bg);
        color: var(--text);
        transition-duration: 150ms;
    }

    .selected:hover {
        background-color: var(--bg-hover);
    }

    .btn-icon {
        @apply h-5 w-5 text-zinc-500;
    }

    :global(.dark) .btn-icon {
        @apply text-zinc-300;
    }

    #duck {
        animation: animate-walk 30s infinite linear;
    }

    @keyframes animate-walk {
        0% {
            transform: translateX(0px);
        }
        100% {
            transform: translateX(150vw);
        }
    }
</style>
