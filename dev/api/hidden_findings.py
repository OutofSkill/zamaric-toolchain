# Standardbibliothek
import sqlite3
from typing import Annotated

# Pakete
from fastapi import APIRouter, Depends, Path as PathParameter, Response
from pydantic import BaseModel, ConfigDict, Field

# Eigene Dateien
from board import SessionRequired, get_now_iso, run_in_transaction
from errors import ApiError
from web import require_own_origin

router = APIRouter()  # Routen für ausgeblendete Funde

FINDING_KEY_PATTERN = r"^[0-9a-f]{64}$"  # Muster des Fundschlüssels (64 Hex-Zeichen)
CHECK_NAME_PATTERN = r"^[a-z0-9_]{1,64}$"  # Muster des Prüfnamens

FindingKeyPath = Annotated[str, PathParameter(pattern=FINDING_KEY_PATTERN)]  # Pfadparameter mit geprüftem Fundschlüssel


class HiddenFindingRequest(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")  # Strenge Typen, keine unbekannten Felder
    key: str = Field(pattern=FINDING_KEY_PATTERN)  # Schlüssel des Funds
    check_name: str = Field(pattern=CHECK_NAME_PATTERN)  # Name der Prüfung, die den Fund gemeldet hat


@router.get("/api/hidden-findings")
async def get_hidden_findings(session: SessionRequired) -> dict:
    def select_hidden_findings(connection: sqlite3.Connection) -> dict:
        """Gibt alle ausgeblendeten Funde zurück, ältester zuerst"""
        rows = connection.execute("select key, check_name, hidden_at from hidden_finding order by hidden_at, key").fetchall()
        return {"hidden": [{"key": row["key"], "check_name": row["check_name"], "hidden_at": row["hidden_at"]} for row in rows]}

    return await run_in_transaction(select_hidden_findings)


@router.post("/api/hidden-findings", status_code=204, dependencies=[Depends(require_own_origin)])
async def post_hidden_finding(body: HiddenFindingRequest, session: SessionRequired) -> Response:
    def insert_hidden_finding(connection: sqlite3.Connection) -> None:
        connection.execute(
            "insert into hidden_finding (key, check_name, hidden_at) values (?, ?, ?) on conflict (key) do nothing",
            (body.key, body.check_name, get_now_iso()),
        )

    await run_in_transaction(insert_hidden_finding)
    return Response(status_code=204)


@router.delete("/api/hidden-findings/{key}", status_code=204, dependencies=[Depends(require_own_origin)])
async def delete_hidden_finding(key: FindingKeyPath, session: SessionRequired) -> Response:
    def delete_hidden_finding_row(connection: sqlite3.Connection) -> None:
        """Löscht den Fund aus hidden_finding und meldet 404, wenn er nicht ausgeblendet war"""
        if connection.execute("delete from hidden_finding where key = ?", (key,)).rowcount == 0:
            raise ApiError(404, "not_found", f"Fund {key} ist nicht ausgeblendet")

    await run_in_transaction(delete_hidden_finding_row)
    return Response(status_code=204)
