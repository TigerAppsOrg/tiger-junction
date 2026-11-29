<script lang="ts">
    import { page } from "$app/stores";
    import { onDestroy, onMount } from "svelte";

    // Only send people back to pages on this site.
    // Parse it the way the browser will, and keep it only if it stays on this
    // origin: "/\\evil.org" passes a startsWith("/") check but the URL parser
    // turns it into https://evil.org/.
    const returnTo = $derived.by(() => {
        const raw = $page.url.searchParams.get("returnTo") ?? "/recalplus";
        try {
            const url = new URL(raw, $page.url.origin);
            if (url.origin === $page.url.origin) {
                return url.pathname + url.search;
            }
        } catch {
            // fall through
        }
        return "/recalplus";
    });

    let step = $state<"credentials" | "duo">("credentials");
    let netid = $state("");
    let password = $state("");
    let busy = $state(false);
    let error = $state("");
    let device = $state("");
    let code = $state<string | null>(null);
    let connectionToken = "";
    let cancelled = false;

    onDestroy(() => (cancelled = true));

    // The Stellic gateway links the netid of the TigerJunction account, so
    // show it rather than asking: nobody can link someone else's Stellic.
    onMount(async () => {
        try {
            const res = await fetch("/api/client/stellic");
            const data = await res.json();
            if (res.status === 401) {
                error = "Please log in to TigerJunction first.";
            } else if (typeof data.netid === "string") {
                netid = data.netid;
            } else if (data.error) {
                error = String(data.error);
            }
        } catch {
            error = "Could not reach the server. Please try again.";
        }
    });

    const post = async (url: string, body?: unknown) => {
        const res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        let data: Record<string, unknown> = {};
        try {
            data = await res.json();
        } catch {
            /* non-JSON error page */
        }
        return { ok: res.ok, status: res.status, data };
    };

    const signIn = async (e: SubmitEvent) => {
        e.preventDefault();
        if (busy) return;
        busy = true;
        error = "";
        try {
            const r = await post("/api/client/stellic/start", { password });
            password = ""; // never keep it around in the page
            if (!r.ok) {
                error =
                    r.status === 401
                        ? "Please log in to TigerJunction first."
                        : String(
                              r.data.detail ??
                                  r.data.error ??
                                  "Login failed. Please try again."
                          );
                return;
            }
            connectionToken = String(r.data.connectionToken ?? "");
            device = String(r.data.device ?? "your phone");
            code =
                typeof r.data.verificationCode === "string"
                    ? r.data.verificationCode
                    : null;
            step = "duo";
            await waitForApproval();
        } catch {
            error = "Could not reach the server. Please try again.";
        } finally {
            busy = false;
        }
    };

    // Each call waits up to ~5 s on the gateway and answers 202 while the
    // push is pending; the gateway gives up after 90 s (410), so poll longer.
    const waitForApproval = async () => {
        const giveUpAt = Date.now() + 3 * 60 * 1000;
        while (!cancelled && Date.now() < giveUpAt) {
            const r = await post("/api/client/stellic/finish", {
                connectionToken
            });
            if (r.status === 202 || r.status === 504) {
                await new Promise(res => setTimeout(res, 1000));
                continue;
            }
            if (r.ok && r.data.status === "active") {
                const sep = returnTo.includes("?") ? "&" : "?";
                window.location.href = `${returnTo}${sep}stellicExport=1`;
                return;
            }
            if (!r.ok) {
                error =
                    r.data.error === "push_not_approved"
                        ? String(
                              r.data.detail ??
                                  "Your Duo push expired or was declined."
                          )
                        : String(r.data.error ?? "Duo login failed.");
                step = "credentials";
                return;
            }
        }
        if (!cancelled) {
            error = "Timed out waiting for Duo. Please try again.";
            step = "credentials";
        }
    };

    const digits = $derived(code ? code.split("").slice(0, 3) : ["", "", ""]);
</script>

<svelte:head>
    <title>Connect Stellic | TigerJunction</title>
</svelte:head>

<main class="page">
    <div class="card">
        <div class="logo" aria-label="TigerJunction">
            <div class="logo-row">
                <span class="tiger">Tiger</span>
                <img src="/tjlogonew.png" alt="" class="logo-img" />
            </div>
            <span class="junction">Junction</span>
        </div>

        {#if step === "credentials"}
            <form class="form" onsubmit={signIn}>
                <p class="hint">
                    Sign in with Princeton to connect your Stellic plan.
                </p>
                <label class="sr-only" for="netid">NetID</label>
                <input
                    id="netid"
                    class="pill"
                    placeholder="NET ID"
                    autocomplete="username"
                    readonly
                    title="The NetID of your TigerJunction account"
                    value={netid} />
                <label class="sr-only" for="password">Password</label>
                <input
                    id="password"
                    class="pill"
                    type="password"
                    placeholder="PASSWORD"
                    autocomplete="current-password"
                    required
                    bind:value={password} />

                {#if error}
                    <p class="error" role="alert">{error}</p>
                {/if}

                <div class="divider"></div>
                <button class="login" type="submit" disabled={busy || !netid}>
                    {busy ? "SIGNING IN…" : "LOGIN"}
                </button>
                <p class="fine">
                    Your password goes straight to Princeton's login and is
                    never stored.
                </p>
            </form>
        {:else}
            <div class="form">
                <span class="duo-label">DUO CODE</span>
                <div class="boxes" aria-live="polite">
                    {#each digits as d}
                        <div class="box">{d}</div>
                    {/each}
                </div>
                <p class="hint">
                    {#if code}
                        Enter this code in the Duo app on <b>{device}</b>, then
                        approve.
                    {:else}
                        Approve the Duo Push sent to <b>{device}</b>.
                    {/if}
                </p>
                <button class="login" type="button" disabled>
                    WAITING FOR APPROVAL…
                </button>
                <button
                    class="link"
                    type="button"
                    onclick={() => {
                        cancelled = true;
                        window.location.reload();
                    }}>
                    Start over
                </button>
            </div>
        {/if}
    </div>
</main>

<style>
    .page {
        min-height: 100vh;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 16px;
        background:
            radial-gradient(
                40% 45% at 22% 30%,
                rgba(196, 186, 232, 0.55),
                transparent 70%
            ),
            radial-gradient(
                40% 40% at 25% 85%,
                rgba(232, 196, 178, 0.5),
                transparent 70%
            ),
            radial-gradient(
                40% 45% at 88% 65%,
                rgba(176, 200, 236, 0.55),
                transparent 70%
            ),
            #ecebea;
        color: #1f2937;
    }
    .card {
        width: 100%;
        max-width: 420px;
        padding: 40px 48px 48px;
        border-radius: 10px;
        background: rgba(245, 243, 244, 0.85);
        backdrop-filter: blur(6px);
    }
    .logo {
        display: flex;
        flex-direction: column;
        align-items: center;
        line-height: 0.9;
        font-family: "Playfair Display", Georgia, "Times New Roman", serif;
        margin-bottom: 36px;
    }
    .logo-row {
        display: flex;
        align-items: flex-end;
        gap: 2px;
    }
    .logo-img {
        height: 52px;
    }
    .tiger {
        color: #5b82f6;
        font-size: 44px;
        font-weight: 700;
    }
    .junction {
        color: #f28c1b;
        font-size: 44px;
        font-weight: 700;
        font-style: italic;
        margin-left: 16px;
    }
    .form {
        display: flex;
        flex-direction: column;
        gap: 16px;
    }
    .pill {
        height: 56px;
        border: 2px solid #5b82f6;
        border-radius: 9999px;
        padding: 0 28px;
        background: transparent;
        color: #1f2937;
        font-size: 15px;
        outline: none;
    }
    .pill::placeholder {
        color: #5b82f6;
        font-weight: 600;
        font-size: 13px;
        letter-spacing: 0.04em;
    }
    .pill:focus {
        box-shadow: 0 0 0 3px rgba(91, 130, 246, 0.25);
    }
    .divider {
        height: 1px;
        background: rgba(0, 0, 0, 0.1);
        margin: 4px 0;
    }
    .login {
        height: 56px;
        border-radius: 9999px;
        background: #5b82f6;
        color: white;
        font-weight: 600;
        letter-spacing: 0.04em;
        transition: background-color 150ms;
    }
    .login:hover:not(:disabled) {
        background: #4a6fe0;
    }
    .login:disabled {
        opacity: 0.75;
        cursor: wait;
    }
    .duo-label {
        color: #5b82f6;
        font-size: 12px;
        font-weight: 600;
        letter-spacing: 0.04em;
    }
    .boxes {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 12px;
    }
    .box {
        aspect-ratio: 3 / 4;
        border-radius: 18px;
        background: #dfe0ee;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 40px;
        font-weight: 700;
        color: #1f2937;
    }
    .hint {
        font-size: 14px;
        color: #4b5563;
        text-align: center;
    }
    .fine {
        font-size: 12px;
        color: #6b7280;
        text-align: center;
    }
    .error {
        font-size: 14px;
        color: #b91c1c;
        text-align: center;
    }
    .link {
        font-size: 13px;
        color: #5b82f6;
        text-decoration: underline;
        align-self: center;
    }
    .sr-only {
        position: absolute;
        width: 1px;
        height: 1px;
        overflow: hidden;
        clip: rect(0 0 0 0);
        white-space: nowrap;
    }
</style>
