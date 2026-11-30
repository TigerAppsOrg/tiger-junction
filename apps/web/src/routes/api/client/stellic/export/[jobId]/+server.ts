import { callGateway, requireNetid } from "$lib/server/stellic";
import type { RequestHandler } from "@sveltejs/kit";
import { exportResponse } from "$lib/server/stellicExport";

/**
 * Outcome of a running export (202 while still running). Each call waits a few
 * seconds on the gateway, so the browser can poll in a simple loop.
 */
export const GET: RequestHandler = async ({ params, locals }) => {
    const auth = await requireNetid(locals);
    if ("error" in auth) return auth.error;

    const res = await callGateway(
        `/actions/${encodeURIComponent(auth.netid)}/export/${encodeURIComponent(params.jobId ?? "")}`,
        { method: "GET" }
    );
    return exportResponse(res, "poll");
};
