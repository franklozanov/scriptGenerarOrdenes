// Archivo y eliminación controlada de una orden. Mantiene un registro durable
// antes de modificar hojas o enviar documentos a la papelera para permitir reintentos.

var ORDEN_ARCHIVE_HEADERS_ = ['IdArchivo', 'Fecha', 'Usuario', 'NoOrden', 'Estado', 'Orden', 'Novedades', 'Tiempos', 'Archivos'];
var ORDEN_ARCHIVE_MAX_CELL_CHARS_ = 45000;
var ORDEN_ARCHIVE_ROW_KEY_ = 'QMS_ARCHIVO_ORDEN';

/**
 * Indica si un número de orden tiene una operación de archivo incompleta.
 * Los escritores de órdenes deben consultar esto dentro de su ScriptLock.
 */
function ordenTieneArchivoPendiente_(ss, noOrden) {
  var sh = ss && ss.getSheetByName('OrdenesArchivadas');
  if (!sh || sh.getLastRow() < 2) return false;
  var rows = sh.getRange(2, 4, sh.getLastRow() - 1, 2).getValues();
  var key = normalizarClaveDoc_(noOrden);
  for (var i = 0; i < rows.length; i++) {
    if (normalizarClaveDoc_(rows[i][0]) === key && String(rows[i][1]) !== 'COMPLETADO') return true;
  }
  return false;
}

/**
 * Archiva una única fila seleccionada, sus historiales y sus PDFs exclusivos.
 * expectedRow debe ser la fila completa capturada antes de la confirmación.
 * actor es el UserID autenticado del administrador.
 */
function archivarYEliminarOrden_(sheet, rowIndex, expectedRow, actor) {
  var lock = LockService.getScriptLock();
  var locked = false;
  var archiveId = '';
  try {
    if (!lock.tryLock(30000)) {
      return { status: 'error', message: 'Hay otra operación de escritura en curso. Intente de nuevo.' };
    }
    locked = true;

    var user = getUserRecordByUserId_(actor);
    if (!user || user.rol !== 'ADMIN') {
      return { status: 'error', message: 'Solo un usuario ADMIN puede archivar y eliminar órdenes.' };
    }

    var ss = SpreadsheetApp.getActiveSpreadsheet();
    if (!sheet || sheet.getParent().getId() !== ss.getId() || sheet.getName() !== 'Ordenes') {
      return { status: 'error', message: 'La hoja seleccionada no es la hoja Ordenes de este archivo.' };
    }
    if (!Number.isInteger(rowIndex) || rowIndex < 2 || rowIndex > sheet.getLastRow() || !Array.isArray(expectedRow)) {
      return { status: 'error', message: 'La selección de la orden ya no es válida. Actualice la hoja e intente de nuevo.' };
    }

    var width = sheet.getLastColumn();
    var headers = sheet.getRange(1, 1, 1, width).getValues()[0];
    if (expectedRow.length !== width) return { status: 'error', message: 'La fila seleccionada cambió. Actualice la hoja e intente de nuevo.' };
    var liveRow = sheet.getRange(rowIndex, 1, 1, width).getValues()[0];
    if (!_ordenArchiveRowsEqual_(liveRow, expectedRow)) {
      return { status: 'error', message: 'La orden cambió después de la confirmación. No se eliminó ningún dato; vuelva a seleccionarla.' };
    }

    var colOrden = getColumnIndexByNameCaseInsensitive(headers, 'NoOrden', false);
    if (!colOrden) return { status: 'error', message: 'No se encontró la columna NoOrden en Ordenes.' };
    var valorOrden = liveRow[colOrden - 1];
    var noOrden = String(valorOrden == null ? '' : valorOrden).trim();
    var noOrdenKey = normalizarClaveDoc_(noOrden);
    var textoOrden = sheet.getRange(rowIndex, colOrden).getDisplayValue().trim();
    if (normalizarClaveDoc_(textoOrden) === noOrdenKey) noOrden = textoOrden;
    if (!noOrdenKey) return { status: 'error', message: 'La orden seleccionada no tiene NoOrden.' };

    var archive = asegurarHojaOrdenesArchivadas_(ss);
    _ordenArchiveValidateHeaders_(archive);
    _ordenArchiveRecoverAbsentCompleted_(archive, sheet);
    var allActive = sheet.getDataRange().getValues();
    var activeMatches = [];
    for (var a = 1; a < allActive.length; a++) {
      if (normalizarClaveDoc_(allActive[a][colOrden - 1]) === noOrdenKey) activeMatches.push(a + 1);
    }
    if (activeMatches.length !== 1 || activeMatches[0] !== rowIndex) {
      return { status: 'error', message: 'Hay otra orden activa con el mismo NoOrden. No se tocaron historiales ni archivos.' };
    }

    var actorLabel = user.userId + (user.nombreCorto ? ' - ' + user.nombreCorto : '');
    var archiveRowIndex = _ordenArchiveFindPending_(archive, noOrdenKey, liveRow, headers);
    if (!archiveRowIndex && _ordenArchiveHasPendingKey_(archive, noOrdenKey)) {
      return { status: 'error', message: 'Hay un archivo anterior pendiente de recuperación para este NoOrden. Use la recuperación administrativa antes de continuar.' };
    }
    var state;
    var filePayload;
    if (archiveRowIndex) {
      archiveId = archive.getRange(archiveRowIndex, 1).getValue();
      state = _ordenArchiveReadState_(archive, archiveRowIndex);
    }
    if (!archiveRowIndex) {
      var novPayload = _ordenArchiveSnapshotHistory_(ss.getSheetByName('RegistroNovedad'), noOrdenKey);
      var timePayload = _ordenArchiveSnapshotHistory_(ss.getSheetByName('LogTiemposProceso'), noOrdenKey);
      filePayload = _ordenArchivePlanFiles_(headers, liveRow, allActive, rowIndex);
      var orderPayload = JSON.stringify({ headers: headers, row: liveRow, formulas: sheet.getRange(rowIndex, 1, 1, width).getFormulas()[0], displayRow: sheet.getRange(rowIndex, 1, 1, width).getDisplayValues()[0] });
      var novJson = JSON.stringify({ status: 'PENDIENTE', data: novPayload });
      var timeJson = JSON.stringify({ status: 'PENDIENTE', data: timePayload });
      var fileJson = JSON.stringify({ status: 'PENDIENTE', fileIds: filePayload.fileIds, sharedPreserved: filePayload.sharedPreserved, indexRefs: filePayload.indexRefs });
      [orderPayload, novJson, timeJson, fileJson].forEach(function(value) {
        if (value.length > ORDEN_ARCHIVE_MAX_CELL_CHARS_) throw new Error('ARCHIVE_TOO_LARGE: El respaldo excede el límite seguro de una celda. No se modificó ningún dato.');
      });
      var nuevoIdArchivo = Utilities.getUuid();
      var stamp = new Date();
      archive.getRange('D:D').setNumberFormat('@');
      archive.appendRow([nuevoIdArchivo, stamp, actorLabel, noOrden, 'PREPARANDO', orderPayload, novJson, timeJson, fileJson]);
      SpreadsheetApp.flush();
      archiveId = nuevoIdArchivo;
      archiveRowIndex = archive.getLastRow();
      state = { status: 'PREPARANDO', novedades: JSON.parse(novJson), tiempos: JSON.parse(timeJson), archivos: JSON.parse(fileJson) };
      Logger.log('ARCHIVO_ORDEN_INICIADO id=' + archiveId + ' NoOrden=' + noOrden + ' Usuario=' + actorLabel);
    }

    // La marca identifica la fila original aunque otra orden reutilice su número.
    var filaMarcada = _ordenArchiveMarkedRow_(sheet, archiveId);
    if (!filaMarcada && state.status === 'PREPARANDO') {
      sheet.getRange(rowIndex + ':' + rowIndex).addDeveloperMetadata(
        ORDEN_ARCHIVE_ROW_KEY_, archiveId, SpreadsheetApp.DeveloperMetadataVisibility.PROJECT
      );
      SpreadsheetApp.flush();
      filaMarcada = _ordenArchiveMarkedRow_(sheet, archiveId);
    }
    if (filaMarcada !== rowIndex) {
      return { status: 'error', message: 'La fila seleccionada no coincide con el archivo pendiente ' + archiveId + '.' };
    }
    if (state.status === 'PREPARANDO') {
      archive.getRange(archiveRowIndex, 5).setValue('PENDIENTE');
      SpreadsheetApp.flush();
    }

    // Cada etapa es repetible. Los datos originales permanecen en las celdas JSON.
    if (state.novedades.status !== 'COMPLETADO') {
      _ordenArchiveAssertNoUnarchivedHistory_(ss.getSheetByName('RegistroNovedad'), noOrdenKey, state.novedades.data);
      _ordenArchiveDeleteHistory_(ss.getSheetByName('RegistroNovedad'), noOrdenKey);
      state.novedades.status = 'COMPLETADO';
      _ordenArchiveWriteJson_(archive, archiveRowIndex, 7, state.novedades);
      SpreadsheetApp.flush();
    }
    if (state.tiempos.status !== 'COMPLETADO') {
      _ordenArchiveAssertNoUnarchivedHistory_(ss.getSheetByName('LogTiemposProceso'), noOrdenKey, state.tiempos.data);
      _ordenArchiveDeleteHistory_(ss.getSheetByName('LogTiemposProceso'), noOrdenKey);
      state.tiempos.status = 'COMPLETADO';
      _ordenArchiveWriteJson_(archive, archiveRowIndex, 8, state.tiempos);
      SpreadsheetApp.flush();
    }
    var valoresActuales = sheet.getDataRange().getValues();
    if (_ordenArchiveMarkedRow_(sheet, archiveId) !== rowIndex ||
        !_ordenArchiveRowsEqual_(valoresActuales[rowIndex - 1], liveRow)) {
      throw new Error('La fila original cambió antes de limpiar los adjuntos.');
    }
    var planActual = _ordenArchivePlanFiles_(headers, liveRow, valoresActuales, rowIndex);
    if (state.archivos.status !== 'COMPLETADO' || planActual.fileIds.length) {
      state.archivos.fileIds = Array.from(new Set(state.archivos.fileIds.concat(planActual.fileIds)));
      state.archivos.sharedPreserved = planActual.sharedPreserved;
      state.archivos.indexRefs = planActual.indexRefs;
      state.archivos.status = 'PENDIENTE';
      _ordenArchiveWriteJson_(archive, archiveRowIndex, 9, state.archivos);
      SpreadsheetApp.flush();

      _ordenArchiveTrashFiles_(planActual.fileIds);
      if (planActual.indexRefs.oa) IndiceDocs.eliminar('OA', planActual.indexRefs.oa);
      if (planActual.indexRefs.coa) IndiceDocs.eliminar('COA', planActual.indexRefs.coa);
      state.archivos.status = 'COMPLETADO';
      _ordenArchiveWriteJson_(archive, archiveRowIndex, 9, state.archivos);
      SpreadsheetApp.flush();
    }

    // Última comprobación de identidad; la fila activa se elimina al final.
    if (rowIndex > sheet.getLastRow() || !_ordenArchiveRowsEqual_(sheet.getRange(rowIndex, 1, 1, width).getValues()[0], liveRow)) {
      throw new Error('La fila activa cambió durante el archivo. La operación quedó pendiente y se puede reintentar.');
    }
    if (_ordenArchiveCountHistory_(ss.getSheetByName('RegistroNovedad'), noOrdenKey) ||
        _ordenArchiveCountHistory_(ss.getSheetByName('LogTiemposProceso'), noOrdenKey)) {
      throw new Error('Hay historiales relacionados agregados durante el archivo. La orden permanece activa; revise y reintente.');
    }
    archive.getRange(archiveRowIndex, 5).setValue('ELIMINANDO_FILA');
    SpreadsheetApp.flush();
    if (_ordenArchiveMarkedRow_(sheet, archiveId) !== rowIndex ||
        !_ordenArchiveRowsEqual_(sheet.getRange(rowIndex, 1, 1, width).getValues()[0], liveRow)) {
      throw new Error('La fila original cambió después de preparar la eliminación.');
    }
    sheet.deleteRow(rowIndex);
    SpreadsheetApp.flush();
    archive.getRange(archiveRowIndex, 5).setValue('COMPLETADO');
    SpreadsheetApp.flush();
    Logger.log('ARCHIVO_ORDEN_COMPLETADO id=' + archive.getRange(archiveRowIndex, 1).getValue() + ' NoOrden=' + noOrden + ' Usuario=' + actorLabel);
    try { logChange('ARCHIVO_ORDEN', 'Orden ' + noOrden + ' y sus historiales archivados; archivos exclusivos enviados a papelera.', actorLabel); }
    catch (auditError) { Logger.log('ERROR_AUDITORIA_ARCHIVO_ORDEN: ' + auditError.message); }
    return { status: 'success', message: 'La orden ' + noOrden + ' y sus historiales fueron archivados. Los documentos compartidos se conservaron.' };
  } catch (e) {
    Logger.log('ERROR_ARCHIVO_ORDEN: ' + (e && e.message ? e.message : e));
    if (!archiveId && e && e.message && e.message.indexOf('ARCHIVE_CONFIG:') === 0) {
      return { status: 'error', message: e.message.substring('ARCHIVE_CONFIG:'.length).trim() + ' No se eliminaron datos activos.' };
    }
    if (e && e.message && e.message.indexOf('ARCHIVE_TOO_LARGE:') === 0) {
      return { status: 'error', message: e.message.substring('ARCHIVE_TOO_LARGE:'.length).trim() };
    }
    return { status: 'error', message: archiveId
      ? 'El archivo ' + archiveId + ' quedó pendiente. Si la fila sigue activa, vuelva a seleccionarla. Si ya desapareció, use Completar archivos interrumpidos.'
      : 'No se pudo crear el respaldo. Revise la configuración y los permisos; no se eliminaron datos activos.' };
  } finally {
    if (locked && lock.hasLock()) lock.releaseLock();
  }
}

function _ordenArchiveValidateHeaders_(sh) {
  var actual = sh.getRange(1, 1, 1, ORDEN_ARCHIVE_HEADERS_.length).getValues()[0];
  if (JSON.stringify(actual) !== JSON.stringify(ORDEN_ARCHIVE_HEADERS_)) {
    throw new Error('La estructura de OrdenesArchivadas no coincide con el esquema esperado.');
  }
}

function _ordenArchiveRowsEqual_(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (var i = 0; i < a.length; i++) {
    var av = a[i] instanceof Date ? a[i].getTime() : a[i];
    var bv = b[i] instanceof Date ? b[i].getTime() : b[i];
    if (av !== bv) return false;
  }
  return true;
}

function _ordenArchiveSnapshotHistory_(sh, noOrdenKey) {
  if (!sh || sh.getLastRow() < 2 || sh.getLastColumn() < 1) return { headers: sh ? sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0] : [], rows: [] };
  var values = sh.getDataRange().getValues();
  var col = getColumnIndexByNameCaseInsensitive(values[0], 'NoOrden', false);
  if (!col) throw new Error('La hoja ' + sh.getName() + ' no tiene columna NoOrden; se abortó antes de cambiar datos.');
  var matched = [];
  for (var i = 1; i < values.length; i++) if (normalizarClaveDoc_(values[i][col - 1]) === noOrdenKey) matched.push(values[i]);
  return { headers: values[0], rows: matched };
}

function _ordenArchiveDeleteHistory_(sh, noOrdenKey) {
  if (!sh || sh.getLastRow() < 2) return;
  var values = sh.getDataRange().getValues();
  var col = getColumnIndexByNameCaseInsensitive(values[0], 'NoOrden', false);
  if (!col) throw new Error('La hoja ' + sh.getName() + ' no tiene columna NoOrden.');
  for (var i = values.length - 1; i >= 1; i--) {
    if (normalizarClaveDoc_(values[i][col - 1]) === noOrdenKey) sh.deleteRow(i + 1);
  }
}

function _ordenArchiveCountHistory_(sh, noOrdenKey) {
  if (!sh || sh.getLastRow() < 2) return 0;
  var data = sh.getDataRange().getValues();
  var col = getColumnIndexByNameCaseInsensitive(data[0], 'NoOrden', false);
  if (!col) throw new Error('La hoja ' + sh.getName() + ' no tiene columna NoOrden.');
  var count = 0;
  for (var i = 1; i < data.length; i++) if (normalizarClaveDoc_(data[i][col - 1]) === noOrdenKey) count++;
  return count;
}

// Permite reintentar con filas ya borradas, pero no elimina entradas agregadas
// después de la captura inicial que aún no estén preservadas en el archivo.
function _ordenArchiveAssertNoUnarchivedHistory_(sh, noOrdenKey, saved) {
  var current = _ordenArchiveSnapshotHistory_(sh, noOrdenKey);
  var available = {};
  (saved.rows || []).forEach(function(row) {
    var key = JSON.stringify(row);
    available[key] = (available[key] || 0) + 1;
  });
  for (var i = 0; i < current.rows.length; i++) {
    var key = JSON.stringify(current.rows[i]);
    if (!available[key]) {
      throw new Error('Se agregó o modificó un historial después del archivo inicial. No se eliminó ese historial; revise el registro pendiente y reintente.');
    }
    available[key]--;
  }
}

function _ordenArchivePlanFiles_(headers, row, activeValues, selectedRow) {
  var config = getPrintConfig_();
  var colOrden = getColumnIndexByNameCaseInsensitive(headers, 'NoOrden', false);
  var colAnalysis = getColumnIndexByNameCaseInsensitive(headers, 'NoAnalisis', false);
  var orderRef = colOrden ? String(row[colOrden - 1] == null ? '' : row[colOrden - 1]).trim() : '';
  var analysisRef = colAnalysis ? String(row[colAnalysis - 1] == null ? '' : row[colAnalysis - 1]).trim() : '';
  var ids = [];
  var shared = [];
  var indexRefs = {};

  function collect(folderId, ref, type, isShared) {
    if (!ref) return;
    if (isShared) { shared.push(type + ':' + ref); return; }
    indexRefs[type === 'OA' ? 'oa' : 'coa'] = ref;
    if (!folderId) throw new Error('No está configurada la carpeta de documentos ' + type + '.');
    var files = buscarPdfsAdjuntos_(DriveApp.getFolderById(folderId), ref);
    files.forEach(function(file) { ids.push(file.getId()); });
  }

  var sharedOrder = false;
  var sharedAnalysis = false;
  for (var i = 1; i < activeValues.length; i++) {
    var sheetRow = i + 1;
    if (sheetRow === selectedRow) continue;
    if (colOrden && normalizarClaveDoc_(activeValues[i][colOrden - 1]) === normalizarClaveDoc_(orderRef)) sharedOrder = true;
    if (colAnalysis && analysisRef && normalizarClaveDoc_(activeValues[i][colAnalysis - 1]) === normalizarClaveDoc_(analysisRef)) sharedAnalysis = true;
  }
  collect(config.DOC_ORDENES, orderRef, 'OA', sharedOrder);
  collect(config.DOC_ANALISIS, analysisRef, 'COA', sharedAnalysis);

  // PDFs finales generados por PrintLogic: Orden_<NoOrden>_<n>.pdf.
  if (!config.DOC_COMPLETO) throw new Error('ARCHIVE_CONFIG: Falta la carpeta DOC_COMPLETO en templates.');
  var folder = DriveApp.getFolderById(config.DOC_COMPLETO);
  var pattern = /^Orden_(.+)_\d+\.pdf$/i;
  var it = folder.getFiles();
  while (it.hasNext()) {
    var file = it.next();
    var match = pattern.exec(file.getName());
    if (file.getMimeType() === MimeType.PDF && match && normalizarClaveDoc_(match[1]) === normalizarClaveDoc_(orderRef)) ids.push(file.getId());
  }
  return { fileIds: ids.filter(function(id, index) { return ids.indexOf(id) === index; }), sharedPreserved: shared, indexRefs: indexRefs };
}

function _ordenArchiveMarkedRow_(orders, archiveId) {
  var marcas = orders.createDeveloperMetadataFinder()
    .withKey(ORDEN_ARCHIVE_ROW_KEY_).withValue(String(archiveId)).find();
  if (marcas.length > 1) throw new Error('Hay más de una fila con la misma marca de archivo.');
  var fila = marcas.length ? marcas[0].getLocation().getRow() : null;
  return fila ? fila.getRow() : null;
}

// La marca desaparece al eliminar su fila. La fase durable evita interpretar
// una fila editada o una orden reutilizada como la orden del archivo anterior.
function _ordenArchiveRecoverAbsentCompleted_(archive, orders) {
  if (archive.getLastRow() < 2) return;
  var rows = archive.getRange(2, 1, archive.getLastRow() - 1, 5).getValues();
  for (var i = 0; i < rows.length; i++) {
    var archiveId = rows[i][0];
    if (rows[i][4] === 'ELIMINANDO_FILA' && !_ordenArchiveMarkedRow_(orders, archiveId)) {
      archive.getRange(i + 2, 5).setValue('COMPLETADO');
      Logger.log('ARCHIVO_ORDEN_RECUPERADO id=' + archiveId + ' NoOrden=' + rows[i][3]);
    }
  }
  SpreadsheetApp.flush();
}

function _ordenArchiveHasPendingKey_(archive, noOrdenKey) {
  if (archive.getLastRow() < 2) return false;
  var rows = archive.getRange(2, 4, archive.getLastRow() - 1, 2).getValues();
  for (var i = 0; i < rows.length; i++) {
    if (normalizarClaveDoc_(rows[i][0]) === noOrdenKey && rows[i][1] !== 'COMPLETADO') return true;
  }
  return false;
}

/** Recupera únicamente cierres inequívocos con todas las limpiezas completas. */
function recuperarArchivosDeOrdenes_(actor) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return { status: 'error', message: 'Hay otra operación de escritura en curso. Intente de nuevo.' };
  try {
    var user = getUserRecordByUserId_(actor);
    if (!user || user.rol !== 'ADMIN') return { status: 'error', message: 'Solo un usuario ADMIN puede recuperar archivos pendientes.' };
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var archive = asegurarHojaOrdenesArchivadas_(ss);
    _ordenArchiveValidateHeaders_(archive);
    var before = _ordenArchiveCountPending_(archive);
    _ordenArchiveRecoverAbsentCompleted_(archive, ss.getSheetByName('Ordenes'));
    var remaining = _ordenArchiveCountPending_(archive);
    var recovered = before - remaining;
    var actorLabel = user.userId + (user.nombreCorto ? ' - ' + user.nombreCorto : '');
    try { logChange('RECUPERA_ARCHIVO_ORDEN', 'Revisión de archivos pendientes; completados inequívocos: ' + recovered + '; requieren revisión: ' + remaining + '.', actorLabel); }
    catch (auditError) { Logger.log('ERROR_AUDITORIA_RECUPERA_ARCHIVO: ' + auditError.message); }
    return { status: remaining ? 'error' : 'success', message: remaining
      ? 'Se recuperaron ' + recovered + ' archivo(s). Quedan ' + remaining + ' pendiente(s). Seleccione su fila original para reanudar la limpieza.'
      : 'Se recuperaron ' + recovered + ' archivo(s) pendiente(s).' };
  } catch (e) {
    Logger.log('ERROR_RECUPERA_ARCHIVO_ORDEN: ' + e.message);
    return { status: 'error', message: 'No se pudieron recuperar los archivos pendientes.' };
  } finally { if (lock.hasLock()) lock.releaseLock(); }
}

function _ordenArchiveCountPending_(archive) {
  var pending = 0;
  if (archive.getLastRow() < 2) return pending;
  var rows = archive.getRange(2, 5, archive.getLastRow() - 1, 1).getValues();
  rows.forEach(function(row) { if (row[0] !== 'COMPLETADO') pending++; });
  return pending;
}

function _ordenArchiveTrashFiles_(fileIds) {
  for (var i = 0; i < fileIds.length; i++) {
    var file = DriveApp.getFileById(fileIds[i]);
    if (!file.isTrashed()) file.setTrashed(true);
  }
}

function _ordenArchiveFindPending_(sh, noOrdenKey, row, headers) {
  if (sh.getLastRow() < 2) return 0;
  var rows = sh.getRange(2, 1, sh.getLastRow() - 1, ORDEN_ARCHIVE_HEADERS_.length).getValues();
  var expectedJson = JSON.stringify({ headers: headers, row: row });
  for (var i = rows.length - 1; i >= 0; i--) {
    if (normalizarClaveDoc_(rows[i][3]) !== noOrdenKey || rows[i][4] === 'COMPLETADO') continue;
    try {
      var saved = JSON.parse(rows[i][5]);
      if (JSON.stringify({ headers: saved.headers, row: saved.row }) === expectedJson) return i + 2;
    } catch (ignored) {}
  }
  return 0;
}

function _ordenArchiveReadState_(sh, rowIndex) {
  return {
    status: sh.getRange(rowIndex, 5).getValue(),
    novedades: JSON.parse(sh.getRange(rowIndex, 7).getValue()),
    tiempos: JSON.parse(sh.getRange(rowIndex, 8).getValue()),
    archivos: JSON.parse(sh.getRange(rowIndex, 9).getValue())
  };
}

function _ordenArchiveWriteJson_(sh, rowIndex, col, obj) {
  var value = JSON.stringify(obj);
  if (value.length > ORDEN_ARCHIVE_MAX_CELL_CHARS_) throw new Error('ARCHIVE_TOO_LARGE: El progreso excede el límite seguro de una celda.');
  sh.getRange(rowIndex, col).setValue(value);
}
