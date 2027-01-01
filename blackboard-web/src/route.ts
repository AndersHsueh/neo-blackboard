import { useCallback, useEffect, useState } from "react";

export type Route = "board" | "settings";

export function resolveRoute(pathname: string): Route {
  const normalized = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  return normalized === "/settings" ? "settings" : "board";
}

export function useRoute() {
  const [route, setRoute] = useState<Route>(() => resolveRoute(window.location.pathname));

  useEffect(() => {
    const onPopState = () => setRoute(resolveRoute(window.location.pathname));
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const navigate = useCallback((to: "/" | "/settings") => {
    if (window.location.pathname !== to) {
      window.history.pushState(null, "", to);
    }
    setRoute(resolveRoute(to));
    window.scrollTo(0, 0);
  }, []);

  return { route, navigate };
}
