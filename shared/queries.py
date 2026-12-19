"""Seitenweises Lesen aus Supabase, gemeinsam für Upload-Tool und Entwicklerseite."""

# Pakete
from supabase import AsyncClient

PAGE_SIZE = 1000  # Zeilen pro Seite, Supabase-Obergrenze je Abfrage ("Max rows")


async def select_all(client: AsyncClient, table: str, columns: str, order_by: list[str], where=None) -> list[dict]:
    """Liest alle Zeilen einer Tabelle, Seite für Seite

    Die feste Sortierung nach [order_by] sorgt dafür, dass beim Blättern keine Zeile
    doppelt kommt oder fehlt. [where] bekommt die Abfrage und hängt Filter an.
    """
    rows = []
    while True:
        query = client.table(table).select(columns)
        if where is not None:
            query = where(query)
        for column in order_by:
            query = query.order(column)
        page = (await query.range(len(rows), len(rows) + PAGE_SIZE - 1).execute()).data
        rows.extend(page)
        if len(page) < PAGE_SIZE:
            return rows


async def call_rpc_paged(client: AsyncClient, function: str, order_by: list[str], parameters: dict | None = None) -> list[dict]:
    rows = []
    while True:
        query = client.rpc(function, parameters or {})
        for column in order_by:
            query = query.order(column)
        page = (await query.range(len(rows), len(rows) + PAGE_SIZE - 1).execute()).data or []
        rows.extend(page)
        if len(page) < PAGE_SIZE:
            return rows


async def load_pending_releases(client: AsyncClient) -> list[dict]:
    """Lädt die Warteliste: neue Songs und Änderungen an freigegebenen, nächste Freigabe zuerst"""
    return await call_rpc_paged(client, "pending_releases", ["release_at", "song_id"])
