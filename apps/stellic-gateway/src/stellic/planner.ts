// Stellic's internal planner API: read a student's plan and change it.
//
// Stellic has no public API. These calls mirror what the Stellic web app sends,
// captured with Proxyman on stellic.princeton.edu (Oct-Nov 2026, Spring 2027
// plan; see the "Stellic Endpoint Notes" doc):
//   - every response starts with )]}', (parseStellicJson strips it)
//   - writes need the csrftoken cookie echoed as X-CSRFToken, plus
//     X-Requested-With, Origin and Referer, as the web app sends them
//   - bodies are form-encoded, except changecoursesection, which sends JSON
//     while still declaring it form-encoded
//
// A lapsed session is redirected to CAS; the client follows that to an HTML
// page and parseStellicJson throws StellicLoginError, the same signal the rest
// of the gateway uses to renew a session.

import type { CookieClient, Response } from "./http.ts";
import { STELLIC_URL, stellicUrl } from "./constants.ts";
import { parseStellicJson } from "./session.ts";

/** Stellic answered, but did not do what was asked. Not a session problem. */
export class StellicRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StellicRequestError";
  }
}

/**
 * Stellic refused a course with a reason the student could override, e.g.
 * { code: 494, text: "Pre-requisites not satisfied for course EGR 153: EGR 151 [UGRD]" }.
 * Stellic's own UI then asks "add anyway?" and resends with force=true.
 */
export class StellicRefusal extends StellicRequestError {
  constructor(
    message: string,
    public readonly code: number | null,
  ) {
    super(message);
    this.name = "StellicRefusal";
  }
}

// ---------- shapes (only the fields the export uses) ----------

export interface StellicPlanCourse {
  code: string;
  plancourse_id: number;
}

export interface StellicPlan {
  plan_id: string;
  /** year index -> [start year, end year], e.g. { "2": [2026, 2027] } */
  academic_years: Record<string, [number, number]>;
  /** semester type (1 Fall, 2 Spring, 3 Summer) -> year index -> term */
  sem_content: {
    id: number;
    content: Record<string, { courses: StellicPlanCourse[] }>;
  }[];
}

/** One meeting pattern: "02:55PM"-style times and lowercase weekday names. */
export interface StellicTiming {
  time: { start: string; end: string };
  days: string[];
}

export interface StellicSection {
  id: number;
  /** "L01", "P03", ... (same naming as the registrar and TigerJunction) */
  name: string;
  timings: StellicTiming[];
  /** For a precept: the lecture(s) it belongs to. */
  parents: { id: number }[];
}

export interface StellicSectionGroup {
  group_name: string; // "Lecture"
  group_short_name: string; // "LEC"
  sections: StellicSection[];
}

/** A course in one plan term, with the sections currently chosen for it. */
export interface StellicTermCourse {
  course: { id: number; code: string; is_registered: boolean };
  section_groups: StellicSectionGroup[];
}

export interface TermArgs {
  planId: string;
  semId: number;
  /** Academic-year index from academic_years, e.g. "2" = 2026-27. */
  year: string;
}

// ---------- client ----------

/** A parsed Stellic response; each method checks the fields it reads. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type StellicJson = any;

export class StellicPlanner {
  constructor(private client: CookieClient) {}

  /** POST /planner/getstudentplan/ : the primary plan, every term. */
  async getStudentPlan(): Promise<StellicPlan> {
    const data = await this.post("/planner/getstudentplan/", {});
    if (!data.success || !data.student_plan?.plan_id) {
      throw new StellicRequestError("Stellic did not return a plan");
    }
    return data.student_plan;
  }

  /**
   * POST /planner/add-course/ : returns the new plancourse_id. `force` is the
   * Stellic UI's "add anyway"; only pass it after the student has said so.
   */
  async addCourse(
    args: TermArgs & { courseCode: string; force?: boolean },
  ): Promise<number | null> {
    const form: Record<string, string> = {
      plan_id: args.planId,
      course_code: args.courseCode,
      sem_id: String(args.semId),
      year: args.year,
    };
    if (args.force) {
      form.force = "true";
      form.force_integrated = "true";
    }
    const data = await this.post("/planner/add-course/", form);
    if (!data.success) {
      const msg = data.message;
      const text = typeof msg === "string" ? msg : msg?.text;
      const code = typeof msg === "object" && msg ? (msg.code ?? null) : null;
      throw new StellicRefusal(
        text || `Stellic did not add ${args.courseCode}`,
        code,
      );
    }
    return data.courses_affected?.[0]?.id ?? null;
  }

  /** POST /planner/remove-course/ : drops one course entry from a term. */
  async removeCourse(
    args: TermArgs & { courseCode: string; planCourseId: number },
  ): Promise<void> {
    const data = await this.post("/planner/remove-course/", {
      plan_id: args.planId,
      course_code: args.courseCode,
      plancourse_id: String(args.planCourseId),
      sem_id: String(args.semId),
      year: args.year,
    });
    if (!data.success) {
      throw new StellicRequestError(
        `Stellic did not remove ${args.courseCode}`,
      );
    }
  }

  /**
   * GET /scheduler/getsemestersections/ : every course in one term with its
   * chosen sections and their meeting times.
   */
  async getSemesterSections(args: TermArgs): Promise<StellicTermCourse[]> {
    const data = await this.get("/scheduler/getsemestersections/", {
      sem_id: String(args.semId),
      year: args.year,
      plan_id: args.planId,
    });
    if (!data.success) {
      throw new StellicRequestError(
        "Stellic did not return the term's sections",
      );
    }
    return data.data_list ?? [];
  }

  /** GET /planner/getsections/ : every section offered for a planned course. */
  async getCourseSections(
    args: TermArgs & {
      courseCode: string;
      physicalYear: number;
      planCourseId: number;
    },
  ): Promise<StellicSectionGroup[]> {
    const data = await this.get("/planner/getsections/", {
      plan_id: args.planId,
      course_code: args.courseCode,
      sem_id: String(args.semId),
      year: args.year,
      physical_year: String(args.physicalYear),
      campus_id: "10", // Main Princeton Location
      plan_course_id: String(args.planCourseId),
    });
    if (!data.success) {
      throw new StellicRequestError(
        `Stellic did not list sections for ${args.courseCode}`,
      );
    }
    return data.data_list ?? [];
  }

  /**
   * POST /planner/changecoursesection/ : sets a planned course's sections.
   * Stellic fills in parents (choosing P03 also sets its lecture) and may add
   * a default precept; returns what it actually stored.
   */
  async changeCourseSections(
    args: TermArgs & {
      courseCode: string;
      planCourseId: number;
      sectionIds: number[];
    },
  ): Promise<StellicSection[]> {
    const res = await this.client.post(
      stellicUrl("/planner/changecoursesection/"),
      {
        json: {
          plan_id: args.planId,
          sem_id: String(args.semId),
          year: args.year,
          section_ids: args.sectionIds,
          course_code: args.courseCode,
          id: args.planCourseId,
        },
        // JSON body, form content type: exactly what the Stellic app sends.
        headers: {
          ...(await this.writeHeaders()),
          "Content-Type": "application/x-www-form-urlencoded",
        },
      },
    );
    const data = this.parse(res);
    if (!data.success) {
      throw new StellicRequestError(
        `Stellic did not set sections for ${args.courseCode}`,
      );
    }
    return data.sections ?? [];
  }
  private async post(
    path: string,
    form: Record<string, string>,
  ): Promise<StellicJson> {
    const res = await this.client.post(stellicUrl(path), {
      form,
      headers: await this.writeHeaders(),
    });
    return this.parse(res);
  }
  private async get(
    path: string,
    params: Record<string, string>,
  ): Promise<StellicJson> {
    const res = await this.client.get(stellicUrl(path), {
      params,
      headers: {
        "X-Requested-With": "XMLHttpRequest",
        Accept: "application/json, text/plain, */*",
        Referer: stellicUrl("/app/planner"),
      },
    });
    return this.parse(res);
  }
  private parse(res: Response): StellicJson {
    // A 4xx/5xx JSON body is still a request failure, not a lapsed session.
    if (res.status >= 400) {
      throw new StellicRequestError(
        `Stellic answered HTTP ${res.status} at ${res.url.split("?", 1)[0]}`,
      );
    }
    return parseStellicJson(res);
  }

  /** Django's CSRF check: echo the csrftoken cookie, from Stellic's origin. */
  private async writeHeaders(): Promise<Record<string, string>> {
    const cookies = await this.client.jar.getCookies(STELLIC_URL);
    const csrf = cookies.find((c) => c.key === "csrftoken")?.value ?? "";
    return {
      "X-CSRFToken": csrf,
      "X-Requested-With": "XMLHttpRequest",
      Accept: "application/json, text/plain, */*",
      Origin: new URL(STELLIC_URL).origin,
      Referer: stellicUrl("/app/planner"),
    };
  }
}
