"""Container 2 des Upload-Tools: Login, Nachschlagedaten und Upload.

Endpunkte und Fehlercodes stehen in der README unter Upload-Tool → Endpunkte.
Container 1 (nginx) leitet alle Anfragen an /api/* unverändert hierher weiter.
Fehlerbehandlung, Origin-Prüfung und Login kommen aus shared/web.py.
"""

# Standardbibliothek
import logging
import sys

# Pakete
from fastapi import BackgroundTasks, Depends, Request, Response

# Eigene Dateien
from file_cleanup import remove_unused_files_in_background
from reference import load_reference
from sessions import Session, get_fresh_client, require_session_and_extend
from songs import load_song
from upload import update_song, upload_song
from web import create_app, require_own_origin

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", stream=sys.stdout)

app = create_app()  # FastAPI-App mit Fehlerbehandlung und Login aus shared/web.py, Einstieg für uvicorn


# Laden

@app.get("/api/reference")
async def get_reference(session: Session = Depends(require_session_and_extend)) -> dict:
    """Gibt die Nachschlagedaten (Kategorien, Level, Instrumente, Stimmen, Songs) für die Website zurück"""
    return await load_reference(await get_fresh_client(session))


@app.get("/api/songs/{song_id}")
async def get_song(song_id: int, session: Session = Depends(require_session_and_extend)) -> dict:
    """Gibt den sichtbaren Stand des Songs zurück, gegen den die Website beim Ändern vergleicht"""
    return await load_song(await get_fresh_client(session), song_id)


# Upload und Änderung

# Nach einem Upload oder einer Änderung räumt Container 2 im Hintergrund
# Dateien weg, auf die keine Zeile mehr zeigt.
@app.post("/api/upload", status_code=201, dependencies=[Depends(require_own_origin)])
async def post_upload(
    request: Request, background_tasks: BackgroundTasks, session: Session = Depends(require_session_and_extend)
) -> Response:
    await upload_song(request, session)
    background_tasks.add_task(remove_unused_files_in_background, session)
    return Response(status_code=201)


@app.post("/api/update", status_code=201, dependencies=[Depends(require_own_origin)])
async def post_update(
    request: Request, background_tasks: BackgroundTasks, session: Session = Depends(require_session_and_extend)
) -> dict:
    release_at = await update_song(request, session)
    background_tasks.add_task(remove_unused_files_in_background, session)
    return {"release_at": release_at}
