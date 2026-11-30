import { useEffect } from "react";
import { useLocation } from "react-router";
import { applyRouteHead, resolveRouteHead } from "../services/seo/routeHead";

/**
 * Keeps the document head aligned with the address.
 *
 * Mounted inside the router but outside <Routes>, so it follows the real
 * location even while a report modal borrows the feed as its background.
 * Renders nothing.
 */
export function RouteHead() {
  const { pathname } = useLocation();
  useEffect(() => {
    applyRouteHead(resolveRouteHead(pathname));
  }, [pathname]);
  return null;
}
