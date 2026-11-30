import { callGateway, requireNetid } from "$lib/server/stellic";
import { json, type RequestHandler } from "@sveltejs/kit";
import { exportResponse } from "$lib/server/stellicExport";

/**
 * Export a schedule into the signed-in student's Stellic plan, through the
 * Stellic gateway's stored session. The netid always comes from the Junction
 * account, never from the request, so a student can only change their own plan.
 *
 * Body: {
 *   term: number,
 *   courses: { code, sections: { name, meetings: { days, start, end }[] }[] }[],
 *   decisions?: { "<Junction code>|<Stellic code>": "replace" | "skip" },
 *   prereqDecisions?: { "<code>": "add" | "skip" },
 *   only?: string[]
 * }
 *
 * 200 { needsDecision: true, conflicts }      nothing written: ask, resend with decisions
 * 200 { needsDecision: false, added, ... }    done (prereqQuestions: ask, resend with only)
 * 202 { status: "pending", jobId }            still running: poll GET ./export/{jobId}
 * 401 { needsLogin: true }                    Stellic not linked, or the link lapsed
 */
export const POST: RequestHandler = async ({ request, locals }) => {
    const auth = await requireNetid(locals);
    if ("error" in auth) return auth.error;

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
        return json({ error: "Invalid request" }, { status: 400 });
    }
    const { term, courses, decisions, prereqDecisions, only } = body as Record<
        string,
        unknown
    >;

    const res = await callGateway(
        `/actions/${encodeURIComponent(auth.netid)}/export`,
        {
            method: "POST",
            body: { term, courses, decisions, prereqDecisions, only }
        }
    );
    return exportResponse(res, "start");
};
