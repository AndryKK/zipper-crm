import type { NextAuthConfig } from "next-auth";

export const authConfig = {
  pages: { signIn: "/login" },
  // Required once more than one domain can reach this app (the .vercel.app
  // one plus any custom domain, e.g. zipper.org.ua) — without it, Auth.js
  // treats the env's NEXTAUTH_URL as the only canonical origin and proxy.ts's
  // `new URL("/login", req.nextUrl.origin)` silently resolves to THAT host
  // instead of whatever domain the request actually came in on, so visiting
  // a custom domain while logged out 307-redirected to
  // https://zipper-crm.vercel.app/login — a different site from the
  // visitor's point of view — instead of staying on the domain they typed.
  trustHost: true,
  session: { strategy: "jwt" },
  callbacks: {
    jwt({ token, user }) {
      if (user) {
        token.id = user.id;
        // Carried alongside id so proxy.ts (page/API access gating, see
        // lib/roles.ts) and the Sidebar (nav filtering) both read the same
        // role without a DB round-trip on every request.
        token.role = (user as { role?: string }).role;
      }
      return token;
    },
    session({ session, token }) {
      if (token && session.user) {
        (session.user as { id?: string; role?: string }).id = token.id as string;
        (session.user as { id?: string; role?: string }).role = token.role as string | undefined;
      }
      return session;
    },
  },
  providers: [],
} satisfies NextAuthConfig;
