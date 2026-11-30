/**
 * UploadLogic.gs
 * 
 * Módulo de lógica de subida de documentos.
 * Contiene funciones para:
 * - Apertura de modal de subida masiva
 * - Obtención de listas de órdenes pendientes
 * - Procesamiento de subida de documentos (Órdenes y Análisis)
 * - Validación y actualización de estado de documentos
 * 
 * FASE 4 - Batch 4.2: Upload Logic
 */

// --- UI: APERTURA DE MODAL ---

/**
 * Abre el modal centralizado de subida de archivos.
 * Muestra UploadCentralModal.html para subida masiva de documentos.
 */
function abrirModalSubidaGeneral() {
  // La validación de identidad se realiza inline dentro de UploadCentralModal.html al cargar
  // (vía getInitialData() → activeEmail → match con hoja Usuarios)
  try {
    var template = HtmlService.createTemplateFromFile('UploadCentralModal');
    var html = template.evaluate()
      .setWidth(700)
      .setHeight(600);
    SpreadsheetApp.getUi().showModelessDialog(html, 'Subida Masiva de Documentos');
  } catch (e) {
    SpreadsheetApp.getUi().alert('Error al abrir el modal: ' + e.message);
  }
}

// --- OBTENCIÓN DE LISTAS PENDIENTES ---

/**
 * Obtiene las listas de órdenes y análisis pendientes de carga.
 * Retorna arrays con los NoOrden según el estado de carga de COA y OA.
 * 
 * @returns {Object} Objeto con arrays de órdenes pendientes por tipo de documento
 * @property {Array<string>} ordenesPendientesOA - Números de orden con OA pendiente
 * @property {Array<string>} ordenesPendientesCOA - Números de orden con COA pendiente
 */
function getOrdersData() {
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName('Ordenes');
    
    if (!sheet) {
      throw new Error("La hoja 'Ordenes' no existe.");
    }
    
    var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    var colNoOrdenCol = getColumnIndexByNameCaseInsensitive(headers, 'NoOrden', true);
    var colEstadoDocumentosCol = getColumnIndexByNameCaseInsensitive(headers, 'EstadoDocumentos', false);
    var colNoAnalisisCol = getColumnIndexByNameCaseInsensitive(headers, 'NoAnalisis', false);
    
    var lastRow = sheet.getLastRow();
    if (lastRow < 2) {
      return { ordenesPendientesOA: [], ordenesPendientesCOA: [], cargadasOA: [], cargadasCOA: [] };
    }
    
    var dataRange = sheet.getRange(2, 1, lastRow - 1, sheet.getLastColumn());
    var data = dataRange.getValues();
    
    var ordenesPendientesOA = [];
    var ordenesPendientesCOA = [];
    var cargadasOA = [];
    var cargadasCOA = [];
    
    for (var i = 0; i < data.length; i++) {
      var noOrden = data[i][colNoOrdenCol - 1];
      var estadoDoc = colEstadoDocumentosCol ? data[i][colEstadoDocumentosCol - 1] : "🔴 Faltan Ambos";
      var noAnalisis = colNoAnalisisCol ? data[i][colNoAnalisisCol - 1] : null;
      
      var noOrdenStr = noOrden ? noOrden.toString().trim() : "";
      var estadoDocStr = estadoDoc ? estadoDoc.toString().trim() : "🔴 Faltan Ambos";
      var noAnalisisStr = noAnalisis ? noAnalisis.toString().trim() : "";
      
      if (!noOrdenStr) continue;
      
      // Lógica para OA
      if (estadoDocStr.indexOf("Faltan Ambos") !== -1 || estadoDocStr.indexOf("Falta OA") !== -1) {
        if (ordenesPendientesOA.indexOf(noOrdenStr) === -1) {
          ordenesPendientesOA.push(noOrdenStr);
        }
      } else if (estadoDocStr.indexOf("Falta COA") !== -1 || estadoDocStr.indexOf("Listos para Imprimir") !== -1) {
        if (cargadasOA.indexOf(noOrdenStr) === -1) {
          cargadasOA.push(noOrdenStr);
        }
      }
      
      // Lógica para COA
      if (noAnalisisStr) {
        if (estadoDocStr.indexOf("Faltan Ambos") !== -1 || estadoDocStr.indexOf("Falta COA") !== -1) {
          if (ordenesPendientesCOA.indexOf(noAnalisisStr) === -1) {
            ordenesPendientesCOA.push(noAnalisisStr);
          }
        } else if (estadoDocStr.indexOf("Falta OA") !== -1 || estadoDocStr.indexOf("Listos para Imprimir") !== -1) {
          if (cargadasCOA.indexOf(noAnalisisStr) === -1) {
            cargadasCOA.push(noAnalisisStr);
          }
        }
      }
    }
    
    Logger.log("✓ Órdenes con OA pendiente: " + ordenesPendientesOA.length + " | Cargadas: " + cargadasOA.length);
    Logger.log("✓ Órdenes con COA pendiente: " + ordenesPendientesCOA.length + " | Cargadas: " + cargadasCOA.length);
    return { 
      ordenesPendientesOA: ordenesPendientesOA, 
      ordenesPendientesCOA: ordenesPendientesCOA,
      cargadasOA: cargadasOA,
      cargadasCOA: cargadasCOA
    };
    
  } catch (e) {
    Logger.log("Error en getOrdersData: " + e.message);
    throw new Error("Error al obtener datos de órdenes: " + e.message);
  }
}

// --- PROCESAMIENTO DE SUBIDA DE DOCUMENTOS ---

/**
 * Procesa la subida de un documento (Orden o Análisis) al sistema.
 * Valida tipo de archivo, busca la referencia en la hoja, maneja sobrescritura,
 * guarda en Drive y actualiza estado en la hoja.
 * 
 * @param {string} base64Data - Datos del archivo en base64
 * @param {string} mimeType - Tipo MIME del archivo
 * @param {string} fileName - Nombre del archivo
 * @param {string} referenceNo - Número de referencia (NoOrden o NoAnalisis)
 * @param {string} docType - Tipo de documento ("Orden de Acondicionamiento" o "Certificado de Analisis")
 * @param {boolean|string} overwriteConfirmed - Confirma reemplazo o solicita reutilizar el PDF existente
 * @param {string} actingUserId - UserID del usuario que ejecuta la acción
 * @returns {Object} Resultado de la operación con status y mensaje
 */
function procesarSubidaDocumentoCentral(base64Data, mimeType, fileName, referenceNo, docType, overwriteConfirmed, actingUserId) {
  var lock = LockService.getScriptLock();
  try {
    var reutilizarArchivo = overwriteConfirmed === 'skipUpload';
    if (!reutilizarArchivo && mimeType !== 'application/pdf') {
      return { status: 'error', message: 'Solo se permiten archivos PDF.' };
    }
    if (!lock.tryLock(30000)) {
      return { status: 'error', message: 'Hay otra actualización de documentos en curso. Intente de nuevo.', diagnostic: 'DOCUMENT_LOCK_TIMEOUT' };
    }

    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheetOrdenes = ss.getSheetByName('Ordenes');
    
    if (!sheetOrdenes) {
      throw new Error("La hoja 'Ordenes' no existe.");
    }

    // Leer toda la data incluyendo encabezados
    var data = sheetOrdenes.getDataRange().getValues();
    var headers = data[0]; // La primera fila son los encabezados
    
    // Mapeo de columnas por nombre de encabezado (base-1 para getRange)
    getColumnIndexByNameCaseInsensitive(headers, 'EstadoDocumentos', true);
    getColumnIndexByName(headers, 'NoOrden', true);
    
    // Determinar la columna objetivo según docType (para búsqueda en array data)
    var targetColName = "";
    var folderKey = "";
    
    if (docType === "Orden de Acondicionamiento") {
      targetColName = "NoOrden";
      folderKey = "DOC_ORDENES";
    } else if (docType === "Certificado de Analisis") {
      targetColName = "NoAnalisis";
      folderKey = "DOC_ANALISIS";
    }
    
    // Validación de seguridad para folderKey
    if (folderKey === "") {
      return { status: 'error', message: "Tipo de documento no reconocido o columnas no configuradas: " + docType };
    }
    
    // Obtener índice de columna objetivo para búsqueda en array (base-0)
    var targetColIdx = getColumnIndexByName(headers, targetColName, true) - 1;
    
    // Logs de auditoría críticos
    Logger.log("--- AUDITORIA DE BUSQUEDA ---");
    Logger.log("DocType: " + docType);
    Logger.log("Indice de Columna Objetivo (0-based): " + targetColIdx);
    Logger.log("Referencia a buscar: " + String(referenceNo).trim().toLowerCase());
    
    // Bucle de búsqueda para TODAS las filas que coincidan
    var targetRowIndices = [];
    var referenceNoStr = String(referenceNo).trim().toLowerCase();
    
    for (var i = 1; i < data.length; i++) {
      var cellValue = data[i][targetColIdx];
      var cellValueStr = cellValue != null ? String(cellValue).trim().toLowerCase() : "";
      
      if (cellValueStr === referenceNoStr) {
        targetRowIndices.push(i + 1); // +1 porque el array es base 0, y las filas de la hoja son base 1
      }
    }

    if (targetRowIndices.length === 0) {
      return { status: 'error', message: 'La referencia "' + referenceNo + '" no existe en la hoja. Puede haber sido eliminada mientras el modal estaba abierto.' };
    }

    // Obtener carpeta desde templates
    var tplSheet = ss.getSheetByName('templates');
    if (!tplSheet) {
      throw new Error("La hoja 'templates' no existe.");
    }

    var tplData = tplSheet.getDataRange().getValues();
    var tplHeaders = tplData[0];
    var folderId = "";
    
    // Obtener índices de columnas por nombre para templates
    var colClaveIdx = getColumnIndexByNameCaseInsensitive(tplHeaders, 'Clave', false);
    var colValorIdx = getColumnIndexByNameCaseInsensitive(tplHeaders, 'Valor', false);
    
    // Si alguna columna no existe, usar índices por defecto
    if (!colClaveIdx) colClaveIdx = 1;
    if (!colValorIdx) colValorIdx = 2;
    
    // Convertir a base-0 para acceso a array
    colClaveIdx = colClaveIdx - 1;
    colValorIdx = colValorIdx - 1;

    for (var i = 1; i < tplData.length; i++) {
      var key = tplData[i][colClaveIdx] ? tplData[i][colClaveIdx].toString().trim() : "";
      if (key === folderKey) {
        folderId = tplData[i][colValorIdx] ? tplData[i][colValorIdx].toString().trim() : "";
        break;
      }
    }

    if (!folderId) {
      throw new Error("No se encontró la clave " + folderKey + " en la hoja 'templates'. Configure el ID de la carpeta correspondiente.");
    }

    // Obtener la carpeta destino
    var folder;
    try {
      folder = DriveApp.getFolderById(folderId);
      Logger.log("Carpeta destino obtenida correctamente.");
    } catch (e) {
      throw new Error("No se puede acceder a la carpeta (ID: " + folderId + "). Verifique que el ID es correcto y que el script tiene permisos de acceso.");
    }

    // Manejo de Históricos (Sobreescritura segura)
    var targetFileName = referenceNo + ".pdf";
    var existingFiles = folder.getFilesByName(targetFileName);
    var archivosAnteriores = [];
    var docFileId;
    
    if (reutilizarArchivo) {
      if (!existingFiles.hasNext()) {
        return { status: 'error', message: 'El PDF guardado ya no está en Drive. Cárguelo de nuevo.', diagnostic: 'DOCUMENT_NOT_FOUND' };
      }
      var existingFile = existingFiles.next();
      if (existingFile.getMimeType() !== MimeType.PDF) {
        return { status: 'error', message: 'El archivo guardado no es un PDF válido. Reemplácelo por el PDF correcto.', diagnostic: 'INVALID_MIME_TYPE' };
      }
      docFileId = existingFile.getId();
    } else {
      if (existingFiles.hasNext() && !overwriteConfirmed) {
        return { status: 'exists', fileName: targetFileName, rowIdx: targetRowIndices[0] };
      }
      while (existingFiles.hasNext()) {
        archivosAnteriores.push(existingFiles.next());
      }
      var decodedData = Utilities.base64Decode(base64Data);
      var blob = Utilities.newBlob(decodedData, mimeType, targetFileName);
      docFileId = folder.createFile(blob).getId();
      archivosAnteriores.forEach(function(file) {
        file.setTrashed(true);
      });
    }

    try {
      var tipoIdx = (folderKey === 'DOC_ORDENES') ? 'OA' : 'COA';
      IndiceDocs.agregar(tipoIdx, docFileId, targetFileName);
      for (var j = 0; j < targetRowIndices.length; j++) {
        actualizarEstadoDocumentosEnHoja(sheetOrdenes, targetRowIndices[j], headers);
      }
      SpreadsheetApp.flush();
    } catch (statusError) {
      Logger.log('Error al actualizar EstadoDocumentos para ' + docType + ' ' + referenceNo + ': ' + statusError.message);
      return {
        status: 'error',
        diagnostic: 'DOCUMENT_STATUS_PENDING',
        message: 'Archivo guardado. Falta actualizar el estado.'
      };
    }

    // Auditoría obligatoria
    var userIdentity = getUserIdentityStringByUserId_(actingUserId);
    var logMessage = "";
    
    if (reutilizarArchivo) {
      logMessage = "Se actualizó EstadoDocumentos para '" + docType + "' (ref: " + referenceNo + ") usando el PDF existente";
    } else if (archivosAnteriores.length > 0) {
      logMessage = "Se REEMPLAZÓ el documento tipo '" + docType + "' para la referencia " + referenceNo + " desde el modal centralizado";
    } else {
      logMessage = "Se subió el documento tipo '" + docType + "' para la referencia " + referenceNo + " desde el modal centralizado";
    }
    
    logChange('CARGA_DOCUMENTO', logMessage, userIdentity);
    
    return { status: 'success', message: 'Documento procesado exitosamente para ' + docType + ' ' + referenceNo + '.' };
    
  } catch (e) {
    Logger.log("Error en procesarSubidaDocumentoCentral: " + e.message);
    return { status: 'error', message: "Error interno del servidor: " + e.message };
  } finally {
    if (lock.hasLock()) lock.releaseLock();
  }
}

/**
 * Elimina un documento (Orden o Análisis) del sistema.
 * 
 * @param {string} referenceNo - Número de referencia
 * @param {string} docType - Tipo de documento
 * @param {string} actingUserId - UserID
 * @returns {Object} Resultado
 */
function eliminarDocumentoCentral(referenceNo, docType, actingUserId) {
  var lock = LockService.getScriptLock();
  try {
    if (!lock.tryLock(30000)) {
      return { status: 'error', message: 'Hay otra actualización de documentos en curso. Intente de nuevo.', diagnostic: 'DOCUMENT_LOCK_TIMEOUT' };
    }
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheetOrdenes = ss.getSheetByName('Ordenes');
    if (!sheetOrdenes) throw new Error("La hoja 'Ordenes' no existe.");

    var data = sheetOrdenes.getDataRange().getValues();
    var headers = data[0];
    
    var targetColName = "";
    var folderKey = "";
    if (docType === "Orden de Acondicionamiento") {
      targetColName = "NoOrden";
      folderKey = "DOC_ORDENES";
    } else if (docType === "Certificado de Analisis") {
      targetColName = "NoAnalisis";
      folderKey = "DOC_ANALISIS";
    }
    
    if (folderKey === "") {
      return { status: 'error', message: "Tipo de documento no reconocido." };
    }
    
    var targetColIdx = getColumnIndexByName(headers, targetColName, true) - 1;
    var targetRowIndices = [];
    var referenceNoStr = String(referenceNo).trim().toLowerCase();
    
    for (var i = 1; i < data.length; i++) {
      var cellValue = data[i][targetColIdx];
      var cellValueStr = cellValue != null ? String(cellValue).trim().toLowerCase() : "";
      if (cellValueStr === referenceNoStr) {
        targetRowIndices.push(i + 1);
      }
    }

    if (targetRowIndices.length === 0) {
      return { status: 'error', message: 'La referencia "' + referenceNo + '" no existe en la hoja.' };
    }

    var tplSheet = ss.getSheetByName('templates');
    var tplData = tplSheet.getDataRange().getValues();
    var tplHeaders = tplData[0];
    var folderId = "";
    var colClaveIdx = getColumnIndexByNameCaseInsensitive(tplHeaders, 'Clave', false) || 1;
    var colValorIdx = getColumnIndexByNameCaseInsensitive(tplHeaders, 'Valor', false) || 2;
    colClaveIdx--; colValorIdx--;

    for (var i = 1; i < tplData.length; i++) {
      var key = tplData[i][colClaveIdx] ? tplData[i][colClaveIdx].toString().trim() : "";
      if (key === folderKey) {
        folderId = tplData[i][colValorIdx] ? tplData[i][colValorIdx].toString().trim() : "";
        break;
      }
    }

    var folder = DriveApp.getFolderById(folderId);
    var targetFileName = referenceNo + ".pdf";
    var existingFiles = folder.getFilesByName(targetFileName);
    var eliminado = false;
    
    while (existingFiles.hasNext()) {
      var file = existingFiles.next();
      file.setTrashed(true);
      eliminado = true;
    }

    if (eliminado) {
      var tipoIdx = (folderKey === 'DOC_ORDENES') ? 'OA' : 'COA';
      try {
        if (typeof IndiceDocs !== 'undefined' && typeof IndiceDocs.eliminar === 'function') {
          IndiceDocs.eliminar(tipoIdx, targetFileName);
        }
      } catch (idxErr) {
        Logger.log('IndiceDocs.eliminar falló: ' + idxErr.message);
      }

      for (var j = 0; j < targetRowIndices.length; j++) {
        actualizarEstadoDocumentosEnHoja(sheetOrdenes, targetRowIndices[j], headers);
      }

      var userIdentity = getUserIdentityStringByUserId_(actingUserId);
      logChange('ELIMINA_DOCUMENTO', "Se eliminó el documento tipo '" + docType + "' para la referencia " + referenceNo + " desde el modal centralizado", userIdentity);
      
      SpreadsheetApp.flush();
      return { status: 'success', message: 'Documento eliminado exitosamente.' };
    } else {
      return { status: 'error', message: 'El documento no se encontró en Drive.' };
    }
  } catch (e) {
    return { status: 'error', message: e.message };
  } finally {
    if (lock.hasLock()) lock.releaseLock();
  }
}
