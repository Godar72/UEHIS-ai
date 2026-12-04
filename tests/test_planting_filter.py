"""Regression tests for POST /planting/filter spatial isolation and radius buffering."""

import os
from unittest.mock import MagicMock
import pytest
from fastapi.testclient import TestClient

from api.main import app
from api.database import get_db
from api.planting import SCENARIO_MAP

client = TestClient(app)

AUTH_HEADERS = {"X-API-Key": os.getenv("UEHIS_API_KEY", "test-mock-internal-api-key")}

SAMPLE_POLYGON = {
    "type": "Polygon",
    "coordinates": [
        [
            [73.920, 18.500],
            [73.935, 18.500],
            [73.935, 18.515],
            [73.920, 18.515],
            [73.920, 18.500],
        ]
    ],
}


def _make_mock_db(features=None, total_units=0, mean_uehi=None, total_candidate_areas=0):
    mock_db = MagicMock()
    geojson = {"type": "FeatureCollection", "features": features or []}
    mock_db.execute.return_value.fetchone.return_value = (
        geojson,
        total_units,
        mean_uehi,
        total_candidate_areas,
    )
    return mock_db


def test_filter_rejects_missing_geometry_and_center():
    resp = client.post("/planting/filter", json={"scenario_id": "100k"}, headers=AUTH_HEADERS)
    assert resp.status_code == 400


def test_filter_rejects_invalid_scenario():
    resp = client.post(
        "/planting/filter",
        json={"scenario_id": "not-a-uuid", "geometry": SAMPLE_POLYGON},
        headers=AUTH_HEADERS,
    )
    assert resp.status_code == 400


def test_filter_polygon_uses_exact_postgis_intersection():
    sample_feature = {
        "type": "Feature",
        "geometry": {"type": "Point", "coordinates": [73.925, 18.508]},
        "properties": {
            "planting_unit_id": "11111111-1111-1111-1111-111111111111",
            "uehi_score": 21.4,
            "risk_level": "Critical",
            "candidate_class": "candidate_other_open_space",
        },
    }
    mock_db = _make_mock_db([sample_feature], total_units=1, mean_uehi=21.4, total_candidate_areas=1)
    app.dependency_overrides[get_db] = lambda: mock_db
    try:
        resp = client.post(
            "/planting/filter",
            json={"scenario_id": "100k", "geometry": {"type": "Feature", "geometry": SAMPLE_POLYGON}},
            headers=AUTH_HEADERS,
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["summary"]["total_units"] == 1
        assert body["summary"]["total_candidate_areas"] == 1
        assert body["summary"]["mean_uehi"] == pytest.approx(21.4)
        assert body["summary"]["risk_distribution"] == {"Critical": 1}
        assert body["summary"]["class_distribution"] == {"Other open space": 1}

        sql_arg, params_arg = mock_db.execute.call_args[0]
        sql_text = str(sql_arg)
        assert "ST_Intersects(pu.geom, poly.geom)" in sql_text
        assert params_arg["scenario_id"] == SCENARIO_MAP["100k"]
    finally:
        app.dependency_overrides.clear()


@pytest.mark.parametrize("radius_m", [500, 1000, 2000, 5000])
def test_filter_circular_buffer_uses_utm_st_buffer(radius_m):
    mock_db = _make_mock_db([], total_units=0, mean_uehi=None, total_candidate_areas=0)
    app.dependency_overrides[get_db] = lambda: mock_db
    try:
        resp = client.post(
            "/planting/filter",
            json={
                "scenario_id": "250k",
                "center": {"lat": 18.5089, "lng": 73.9259},
                "radius_m": radius_m,
            },
            headers=AUTH_HEADERS,
        )
        assert resp.status_code == 200
        sql_arg, params_arg = mock_db.execute.call_args[0]
        sql_text = str(sql_arg)
        assert "ST_Buffer" in sql_text
        assert "32643" in sql_text
        assert params_arg["radius_m"] == float(radius_m)
        assert params_arg["scenario_id"] == SCENARIO_MAP["250k"]
    finally:
        app.dependency_overrides.clear()
