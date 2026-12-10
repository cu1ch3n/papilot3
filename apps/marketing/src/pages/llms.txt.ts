import type { APIRoute } from "astro";

import {
  ANDROID_PLAY_STORE_URL,
  GITHUB_REPOSITORY_URL,
  IOS_APP_STORE_URL,
  NPM_PACKAGE_NAME,
  npxCommand,
} from "../lib/site";
import { absoluteUrl, SITE_TAGLINE } from "../lib/seo";

// https://llmstxt.org: a plain index that tells AI agents which domain and links are official.
export const GET: APIRoute = () => {
  const npx = npxCommand("latest");
  const npmBuild = npx === null ? "" : `the \`${NPM_PACKAGE_NAME}\` package on npm (\`${npx}\`), `;
  const npmLink =
    npx === null
      ? ""
      : `- [npm package](https://www.npmjs.com/package/${NPM_PACKAGE_NAME}): run \`${npx}\`\n`;
  const body = `# Papilot

> ${SITE_TAGLINE}. Papilot is free, MIT-licensed, and built by Papilot contributors. It runs Claude Code, Codex, Grok Build, Muse Code, OpenCode, Antigravity, and other coding agents from one desktop, web, and mobile app.

The only official websites are https://papilot.ai and the web app at https://app.papilot.ai. Official builds come from ${absoluteUrl("/download")}, ${GITHUB_REPOSITORY_URL}/releases, ${npmBuild}the iOS App Store, and Google Play. Any other website that offers a Papilot download is not affiliated with Papilot.

## Official links

- [Documentation](${absoluteUrl("/docs")}): the user guide; its own index for agents is ${absoluteUrl("/docs/llms.txt")}
- [Download Papilot](${absoluteUrl("/download")}): macOS, Windows, and Linux installers
- [Web app](https://app.papilot.ai): connect to a Papilot server from a browser
- [Source code](${GITHUB_REPOSITORY_URL}): the MIT-licensed repository
- [Releases](${GITHUB_REPOSITORY_URL}/releases): release builds and changelogs
${npmLink}- [iOS app](${IOS_APP_STORE_URL})
- [Android app](${ANDROID_PLAY_STORE_URL})

## Policies

- [Security policy](${absoluteUrl("/security-policy")})
- [Privacy policy](${absoluteUrl("/privacy-policy")})
`;
  return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
};
