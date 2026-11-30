import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { get } from "svelte/store";
import { createServer } from "vite";

let server;
let stores;
let settings;
const term = 1274;
const courses = [
    { id: 1, code: "HIS201", title: "World History", dists: ["HA"], status: 0 },
    {
        id: 2,
        code: "ART202",
        title: "Art and Society",
        dists: ["HA", "LA"],
        status: 1
    },
    { id: 3, code: "DAN203", title: "Dance", dists: ["LA"], status: 0 },
    { id: 4, code: "ECO204", title: "Economics", dists: ["SA"], status: 0 },
    {
        id: 5,
        code: "WRI505",
        title: "Public Scholarship",
        dists: [],
        status: 0
    },
    {
        id: 6,
        code: "HIS206",
        title: "Cancelled History",
        dists: ["HA"],
        status: 2
    }
];

before(async () => {
    // Load the real store through Vite so SvelteKit's aliases are resolved.
    // No database, browser session, or live course API is involved.
    server = await createServer({
        server: { middlewareMode: true },
        appType: "custom"
    });
    stores = await server.ssrLoadModule("/src/lib/stores/recal.ts");
});

after(async () => {
    await server?.close();
});

beforeEach(() => {
    settings = structuredClone(stores.DEFAULT_SETTINGS);
    stores.rawCourseData.set({ [term]: structuredClone(courses) });
    stores.searchCourseData.reset(term);
    stores.searchResults.set([]);
});

async function search(query = "") {
    await stores.searchResults.search(query, term, settings);
    return get(stores.searchResults).map(course => course.code);
}

test("the default empty search stays empty", async () => {
    assert.deepEqual(await search(), []);
});

test("selecting HA alone returns HA courses without Show All or a query", async () => {
    settings.filters.Dists.enabled = true;
    settings.filters.Dists.values.HA = true;
    assert.deepEqual(await search(), ["ART202", "HIS201"]);
});

test("multiple distributions match any selected requirement", async () => {
    settings.filters.Dists.enabled = true;
    settings.filters.Dists.values.HA = true;
    settings.filters.Dists.values.SA = true;
    assert.deepEqual(await search(), ["ART202", "ECO204", "HIS201"]);
});

test("No Dist includes courses with no distribution only when selected", async () => {
    settings.filters.Dists.enabled = true;
    assert.deepEqual(await search(), []);
    settings.filters.Dists.values["No Dist"] = true;
    assert.deepEqual(await search(), ["WRI505"]);
});

test("text searches still narrow distribution results", async () => {
    settings.filters.Dists.enabled = true;
    settings.filters.Dists.values.HA = true;
    assert.deepEqual(await search("history"), ["HIS201"]);
    assert.deepEqual(await search("ar"), ["ART202"]);
});

test("other explicit filters work without a query", async () => {
    settings.filters["Open Only"].enabled = true;
    assert.deepEqual(await search(), ["DAN203", "ECO204", "HIS201", "WRI505"]);
});

test("Show All continues past Dance and still excludes cancelled courses", async () => {
    settings.filters["Show All"].enabled = true;
    assert.deepEqual(await search(), [
        "ART202",
        "DAN203",
        "ECO204",
        "HIS201",
        "WRI505"
    ]);
});

test("an unfiltered three-letter query still matches department codes", async () => {
    assert.deepEqual(await search("his"), ["HIS201"]);
});
