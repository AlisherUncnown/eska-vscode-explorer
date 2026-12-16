import { test } from "node:test";
import assert from "node:assert/strict";
import {
  changesSourceAuthorization, isStructuralMetadataRequest, isUnrepeatableMetadataRequest, resourceUploadPrefixes,
} from "../out/metadata-request-policy.js";

test("stateful uploads never retry and only apply invalidates source authorization", () => {
  for (const prefix of resourceUploadPrefixes) {
    for (const action of ["Begin", "Chunk", "Preview", "Apply", "Close"]) {
      const method = prefix + action;
      assert.equal(isUnrepeatableMetadataRequest(method), true, method);
      assert.equal(isStructuralMetadataRequest(method), action === "Apply", method);
      assert.equal(changesSourceAuthorization(method), action === "Apply", method);
    }
  }
  for (const method of ["metadata/pictureImportPreview", "metadata/wsImportPreview", "metadata/htmlPageAddPreview"])
    assert.ok(isUnrepeatableMetadataRequest(method), method);
  for (const method of ["metadata/htmlPageAddInfo", "metadata/commonHtmlTemplate", "metadata/objects"]) {
    assert.equal(isUnrepeatableMetadataRequest(method), false, method);
    assert.equal(isStructuralMetadataRequest(method), false, method);
    assert.equal(changesSourceAuthorization(method), false, method);
  }
});
