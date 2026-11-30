import { json } from "@sveltejs/kit";

/**
 * Turn the gateway's export answer into what the Export button expects.
 * Outcomes (200) and "still running" (202) pass through unchanged.
 */
export async function exportResponse(
    res: Response,
    kind: "start" | "poll"
): Promise<Response> {
    if (res.status === 200 || res.status === 202) return res;

    const body = (await res
        .clone()
        .json()
        .catch(() => ({}))) as { error?: string; detail?: string };

    // Never linked (404 on start) or the link lapsed: sign in to Stellic again.
    if (
        (kind === "start" && res.status === 404) ||
        body.error === "needs_reconnect"
    ) {
        return json({ needsLogin: true }, { status: 401 });
    }
    if (kind === "poll" && res.status === 404) {
        return json(
            { error: "This export expired. Please export again." },
            { status: 410 }
        );
    }
    if (body.error === "export_in_progress") {
        return json(
            { error: "An export to Stellic is already running" },
            { status: 409 }
        );
    }
    if (res.status === 400) {
        return json({ error: "Invalid export request" }, { status: 400 });
    }
    return json(
        { error: body.detail ?? body.error ?? "Export to Stellic failed" },
        { status: res.status >= 500 ? res.status : 502 }
    );
}
