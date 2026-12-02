import { Certificate } from "aws-cdk-lib/aws-certificatemanager";
import type { SSTConfig } from "sst";
import { Cron, SvelteKitSite } from "sst/constructs";

export default {
  config(_input) {
    return {
      name: "tiger-junction",
      region: "us-east-1",
    };
  },
  stacks(app) {
    app.stack(function Site({ stack }) {
      const site = new SvelteKitSite(stack, "site", {
        // Runtime env of the site's server function ($env/dynamic/private).
        // Values come from the deploy job's env in .github/workflows/cd.yml.
        // The first three were previously set by hand on the function; they
        // are listed so that deploys keep them.
        environment: {
          PUBLIC_SUPABASE_URL: process.env.PUBLIC_SUPABASE_URL ?? "",
          PUBLIC_SUPABASE_ANON_KEY: process.env.PUBLIC_SUPABASE_ANON_KEY ?? "",
          REDIS_PASSWORD: process.env.REDIS_PASSWORD ?? "",
          STELLIC_GATEWAY_URL: process.env.STELLIC_GATEWAY_URL ?? "",
          STELLIC_GATEWAY_TOKEN: process.env.STELLIC_GATEWAY_TOKEN ?? "",
        },
        customDomain: {
          isExternalDomain: true,
          domainName: "junction.tigerapps.org",
          cdk: {
            certificate: Certificate.fromCertificateArn(stack, "33579ba9-6a6d-4918-b2fe-587f745d2851", "arn:aws:acm:us-east-1:104733724423:certificate/33579ba9-6a6d-4918-b2fe-587f745d2851"),
          }
        }
      });
      stack.addOutputs({
        url: site.url,
      });

      // Calendar refresh cron job
      new Cron(stack, "calRefresh", {
        schedule: "rate(1 day)",
        job: {
          function: {
            handler: "src/lib/functions/refreshCals.handler",
            timeout: "5 minutes",
            memorySize: 512,
            environment: {
              PUBLIC_SUPABASE_URL: process.env.PUBLIC_SUPABASE_URL ?? "",
              SERVICE_KEY: process.env.SERVICE_KEY ?? "",
            },
          }
        }
      });
    });
  },
} satisfies SSTConfig;
