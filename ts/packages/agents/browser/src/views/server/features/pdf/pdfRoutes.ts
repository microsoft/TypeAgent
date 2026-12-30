// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Express, Request, Response } from "express";
import path from "path";
import { fileURLToPath } from "url";
import { SSEManager, FeatureConfig } from "../../core/types.js";
import { SSEManagerImpl } from "../../core/sseManager.js";
import { PDFService } from "./pdfService.js";
import { UrlDocumentMappingService } from "./urlDocumentMappingService.js";
import {
    PDFSSEEvent,
    PDFAnnotation,
    PDFBookmark,
    UserPresence,
} from "@typeagent/browser-control-rpc/pdfTypes";
import registerDebug from "debug";

const debug = registerDebug("typeagent:views:server:pdf:routes");

type DocumentParams = { documentId: string };
type DocumentRequest = Request<DocumentParams>;
type AnnotationRequest = Request<DocumentParams & { annotationId: string }>;
type BookmarkRequest = Request<DocumentParams & { bookmarkId: string }>;

function escapeHtml(input: string): string {
    return input
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;")
        .replace(/\//g, "&#x2F;");
}

function sanitizeObject<T>(value: T): T {
    if (typeof value === "string") {
        return escapeHtml(value) as unknown as T;
    }

    if (Array.isArray(value)) {
        return value.map((item) => sanitizeObject(item)) as unknown as T;
    }

    if (value && typeof value === "object") {
        const result: Record<string, unknown> = {};
        for (const [key, v] of Object.entries(
            value as Record<string, unknown>,
        )) {
            result[key] = sanitizeObject(v);
        }
        return result as T;
    }

    return value;
}

function sanitizeAnnotation(annotation: PDFAnnotation): PDFAnnotation {
    return sanitizeObject(annotation);
}

// Get the directory name in ESM
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * PDF feature routes configuration
 */
export class PDFRoutes {
    private pdfService: PDFService;
    private urlMappingService: UrlDocumentMappingService;
    private sseManager?: SSEManager;

    constructor() {
        this.pdfService = new PDFService();
        this.urlMappingService = new UrlDocumentMappingService();
    }

    /**
     * Initialize the PDF routes
     */
    async initialize(): Promise<void> {
        await this.urlMappingService.initialize();
        await this.pdfService.initialize();
    }

    /**
     * Create the feature configuration for PDF
     */
    static createFeatureConfig(): FeatureConfig {
        const pdfRoutes = new PDFRoutes();

        return {
            name: "pdf",
            basePath: "/pdf",
            setupRoutes: (app: Express) => pdfRoutes.setupRoutes(app),
            setupSSE: (sseManager: SSEManager) =>
                pdfRoutes.setupSSE(sseManager),
            initialize: () => pdfRoutes.initialize(),
        };
    }

    /**
     * Setup SSE for PDF
     */
    setupSSE(sseManager: SSEManager): void {
        this.sseManager = sseManager;
        debug("PDF SSE setup complete");
    }

    /**
     * Broadcast update to connected clients for a specific document
     */
    private broadcastUpdate(
        documentId: string,
        eventType: string,
        data: any,
        userId?: string,
    ): void {
        if (!this.sseManager) {
            debug("No SSE manager available for broadcast");
            return;
        }

        const eventData: PDFSSEEvent = {
            type: eventType as any,
            data: data,
            timestamp: new Date().toISOString(),
            documentId,
            userId,
        };

        // Broadcast to the document-specific namespace
        this.sseManager.broadcast(`pdf-${documentId}`, eventData);
    }

    /**
     * Setup all PDF routes
     */
    setupRoutes(app: Express): void {
        // Serve the PDF viewer page
        app.get("/pdf", this.servePDFViewer.bind(this));
        app.get("/pdf/", this.servePDFViewer.bind(this));
        app.get("/pdf/:documentId", this.servePDFViewer.bind(this));

        // Document management
        app.get("/api/pdf/documents", this.getDocuments.bind(this));
        app.get("/api/pdf/:documentId", this.getDocument.bind(this));
        app.post("/api/pdf/upload", this.uploadDocument.bind(this));
        app.get(
            "/api/pdf/:documentId/download",
            this.downloadDocument.bind(this),
        );

        // URL to Document ID mapping
        app.post("/api/pdf/url-to-id", this.getDocumentIdFromUrl.bind(this));
        app.get("/api/pdf/mappings", this.getAllMappings.bind(this));
        app.get("/api/pdf/mappings/stats", this.getMappingStats.bind(this));

        // SSE endpoint for real-time updates
        app.get(
            "/api/pdf/:documentId/events",
            this.handleSSEConnection.bind(this),
        );

        // Annotations
        app.get(
            "/api/pdf/:documentId/annotations",
            this.getAnnotations.bind(this),
        );
        app.post(
            "/api/pdf/:documentId/annotations",
            this.addAnnotation.bind(this),
        );
        app.put(
            "/api/pdf/:documentId/annotations/:annotationId",
            this.updateAnnotation.bind(this),
        );
        app.delete(
            "/api/pdf/:documentId/annotations/:annotationId",
            this.deleteAnnotation.bind(this),
        );

        // Annotation Library - Global annotation endpoints
        app.get("/api/pdf/annotations/all", this.getAllAnnotations.bind(this));
        app.get(
            "/api/pdf/annotations/search",
            this.searchAnnotations.bind(this),
        );

        // Bookmarks
        app.get("/api/pdf/:documentId/bookmarks", this.getBookmarks.bind(this));
        app.post("/api/pdf/:documentId/bookmarks", this.addBookmark.bind(this));
        app.delete(
            "/api/pdf/:documentId/bookmarks/:bookmarkId",
            this.deleteBookmark.bind(this),
        );

        // User presence
        app.post(
            "/api/pdf/:documentId/presence",
            this.updatePresence.bind(this),
        );
        app.get("/api/pdf/:documentId/presence", this.getPresence.bind(this));

        debug("PDF routes setup complete");
    }

    /**
     * Serve the PDF viewer page
     */
    private servePDFViewer(req: Request, res: Response): void {
        // Serve the built PDF viewer HTML
        res.sendFile(
            path.join(
                __dirname,
                "..",
                "..",
                "..",
                "..",
                "public",
                "pdf",
                "index.html",
            ),
        );
    }
    /**
     * Handle SSE connection for a specific PDF document
     */
    private handleSSEConnection(req: DocumentRequest, res: Response): void {
        if (!this.sseManager) {
            res.status(500).json({ error: "SSE not configured" });
            return;
        }

        const documentId = req.params.documentId;
        if (!documentId) {
            res.status(400).json({ error: "Document ID required" });
            return;
        }

        // Verify document exists
        const document = this.pdfService.getDocument(documentId);
        if (!document) {
            res.status(404).json({ error: "Document not found" });
            return;
        }

        SSEManagerImpl.setupSSEHeaders(res);
        this.sseManager.addClient(`pdf-${documentId}`, res);

        debug(`New PDF SSE client connected for document ${documentId}`);
    }

    /**
     * Get all documents
     */
    private getDocuments(req: Request, res: Response): void {
        try {
            const documents = this.pdfService.getAllDocuments();
            res.json(documents);
        } catch (error) {
            debug("Error getting documents:", error);
            res.status(500).json({ error: "Failed to get documents" });
        }
    }

    /**
     * Get specific document
     */
    private getDocument(req: DocumentRequest, res: Response): void {
        try {
            const documentId = req.params.documentId;
            const document = this.pdfService.getDocument(documentId);

            if (!document) {
                res.status(404).json({ error: "Document not found" });
                return;
            }

            res.json(document);
        } catch (error) {
            debug("Error getting document:", error);
            res.status(500).json({ error: "Failed to get document" });
        }
    }

    /**
     * Upload new document (placeholder implementation)
     */
    private uploadDocument(req: Request, res: Response): void {
        res.status(501).json({
            error: "Upload functionality not yet implemented",
        });
    }

    /**
     * Download document (placeholder implementation)
     */
    private downloadDocument(req: Request, res: Response): void {
        res.status(501).json({
            error: "Download functionality not yet implemented",
        });
    }

    /**
     * Get annotations for a document
     */
    private async getAnnotations(
        req: DocumentRequest,
        res: Response,
    ): Promise<void> {
        try {
            const documentId = req.params.documentId;
            const annotations =
                await this.pdfService.getAnnotations(documentId);
            res.json(annotations);
        } catch (error) {
            debug("Error getting annotations:", error);
            res.status(500).json({ error: "Failed to get annotations" });
        }
    }

    /**
     * Add annotation to a document
     */
    private async addAnnotation(
        req: DocumentRequest,
        res: Response,
    ): Promise<void> {
        try {
            const documentId = req.params.documentId;
            const annotationData = req.body;

            const annotation: PDFAnnotation = {
                ...annotationData,
                id: this.pdfService.generateId(),
                documentId,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
            };

            const sanitizedAnnotation = sanitizeAnnotation(annotation);
            const savedAnnotation =
                await this.pdfService.addAnnotation(sanitizedAnnotation);

            // Broadcast to other clients
            this.broadcastUpdate(
                documentId,
                "annotation-added",
                savedAnnotation,
            );

            res.status(201).json(savedAnnotation);
        } catch (error) {
            debug("Error adding annotation:", error);
            res.status(400).json({ error: "Failed to add annotation" });
        }
    }

    /**
     * Update annotation
     */
    private async updateAnnotation(
        req: AnnotationRequest,
        res: Response,
    ): Promise<void> {
        try {
            const documentId = req.params.documentId;
            const annotationId = req.params.annotationId;
            const annotationData = req.body;

            const annotation: PDFAnnotation = {
                ...annotationData,
                id: annotationId,
                documentId,
            };

            const sanitizedAnnotation = sanitizeAnnotation(annotation);
            const updatedAnnotation =
                await this.pdfService.updateAnnotation(sanitizedAnnotation);

            if (!updatedAnnotation) {
                res.status(404).json({ error: "Annotation not found" });
                return;
            }

            // Broadcast to other clients
            this.broadcastUpdate(
                documentId,
                "annotation-updated",
                updatedAnnotation,
            );

            res.json(updatedAnnotation);
        } catch (error) {
            debug("Error updating annotation:", error);
            res.status(400).json({ error: "Failed to update annotation" });
        }
    }

    /**
     * Delete annotation
     */
    private async deleteAnnotation(
        req: AnnotationRequest,
        res: Response,
    ): Promise<void> {
        try {
            const documentId = req.params.documentId;
            const annotationId = req.params.annotationId;

            const deleted = await this.pdfService.deleteAnnotation(
                documentId,
                annotationId,
            );

            if (!deleted) {
                res.status(404).json({ error: "Annotation not found" });
                return;
            }

            // Broadcast to other clients
            this.broadcastUpdate(documentId, "annotation-deleted", {
                id: annotationId,
            });

            res.status(204).send();
        } catch (error) {
            debug("Error deleting annotation:", error);
            res.status(500).json({ error: "Failed to delete annotation" });
        }
    }

    /**
     * Get bookmarks for a document
     */
    private getBookmarks(req: DocumentRequest, res: Response): void {
        try {
            const documentId = req.params.documentId;
            const bookmarks = this.pdfService.getBookmarks(documentId);
            const sanitizedBookmarks = bookmarks.map(
                sanitizeObject<PDFBookmark>,
            );
            res.json(sanitizedBookmarks);
        } catch (error) {
            debug("Error getting bookmarks:", error);
            res.status(500).json({ error: "Failed to get bookmarks" });
        }
    }

    /**
     * Add bookmark to a document
     */
    private addBookmark(req: DocumentRequest, res: Response): void {
        try {
            const documentId = req.params.documentId;
            const bookmarkData = req.body;

            const bookmark: PDFBookmark = {
                ...bookmarkData,
                id: this.pdfService.generateId(),
                documentId,
                createdAt: new Date().toISOString(),
            };

            const sanitizedBookmark = sanitizeObject<PDFBookmark>(bookmark);

            const savedBookmark =
                this.pdfService.addBookmark(sanitizedBookmark);

            // Broadcast to other clients
            this.broadcastUpdate(documentId, "bookmark-added", savedBookmark);

            res.status(201).json(savedBookmark);
        } catch (error) {
            debug("Error adding bookmark:", error);
            res.status(400).json({ error: "Failed to add bookmark" });
        }
    }

    /**
     * Delete bookmark
     */
    private deleteBookmark(req: BookmarkRequest, res: Response): void {
        try {
            const documentId = req.params.documentId;
            const bookmarkId = req.params.bookmarkId;

            const deleted = this.pdfService.deleteBookmark(
                documentId,
                bookmarkId,
            );

            if (!deleted) {
                res.status(404).json({ error: "Bookmark not found" });
                return;
            }

            // Broadcast to other clients
            this.broadcastUpdate(documentId, "bookmark-deleted", {
                id: bookmarkId,
            });

            res.status(204).send();
        } catch (error) {
            debug("Error deleting bookmark:", error);
            res.status(500).json({ error: "Failed to delete bookmark" });
        }
    }

    /**
     * Update user presence
     */
    private updatePresence(req: DocumentRequest, res: Response): void {
        try {
            const documentId = req.params.documentId;
            const presenceData = req.body;

            const presence: UserPresence = {
                ...presenceData,
                lastSeen: new Date().toISOString(),
            };

            const sanitizedPresence = sanitizeObject<UserPresence>(presence);

            this.pdfService.updateUserPresence(documentId, sanitizedPresence);

            // Broadcast to other clients
            this.broadcastUpdate(
                documentId,
                "user-joined",
                sanitizedPresence,
                sanitizedPresence.userId,
            );

            res.json(sanitizedPresence);
        } catch (error) {
            debug("Error updating presence:", error);
            res.status(400).json({ error: "Failed to update presence" });
        }
    }

    /**
     * Get user presence for a document
     */
    private getPresence(req: DocumentRequest, res: Response): void {
        try {
            const documentId = req.params.documentId;
            const presence = this.pdfService.getUserPresence(documentId);
            res.json(presence);
        } catch (error) {
            debug("Error getting presence:", error);
            res.status(500).json({ error: "Failed to get presence" });
        }
    }

    /**
     * Get or create document ID from URL
     */
    private async getDocumentIdFromUrl(
        req: Request,
        res: Response,
    ): Promise<void> {
        try {
            const url = req.body?.url;

            if (!url) {
                res.status(400).json({ error: "URL is required" });
                return;
            }

            // Validate URL format
            try {
                new URL(url);
            } catch (error) {
                res.status(400).json({ error: "Invalid URL format" });
                return;
            }

            const documentId =
                await this.urlMappingService.getOrCreateDocumentId(url);
            const mapping =
                await this.urlMappingService.getDocumentById(documentId);

            // Ensure the document is registered with the PDF service for SSE and other operations
            if (!this.pdfService.getDocument(documentId)) {
                // Extract filename from URL
                const urlObj = new URL(url);
                const filename =
                    urlObj.pathname.split("/").pop() || "document.pdf";

                // Create a document record
                const document = {
                    id: documentId,
                    title: filename,
                    filename: filename,
                    size: 0, // Unknown until downloaded
                    pageCount: 0, // Unknown until processed
                    uploadDate: mapping?.createdAt || new Date().toISOString(),
                    lastModified:
                        mapping?.lastAccessedAt || new Date().toISOString(),
                    mimeType: "application/pdf",
                    path: url, // Store original URL as path
                };

                this.pdfService.addDocument(document);
                debug(`Registered document from URL: ${documentId} -> ${url}`);
            }

            res.json({
                documentId,
                url: mapping?.url,
                createdAt: mapping?.createdAt,
                lastAccessedAt: mapping?.lastAccessedAt,
            });
        } catch (error) {
            debug("Error getting document ID from URL:", error);
            res.status(500).json({ error: "Failed to get document ID" });
        }
    }

    /**
     * Get all URL mappings
     */
    private async getAllMappings(req: Request, res: Response): Promise<void> {
        try {
            const mappings = await this.urlMappingService.getAllMappings();
            res.json(mappings);
        } catch (error) {
            debug("Error getting mappings:", error);
            res.status(500).json({ error: "Failed to get mappings" });
        }
    }

    /**
     * Get mapping statistics
     */
    private async getMappingStats(req: Request, res: Response): Promise<void> {
        try {
            const stats = await this.urlMappingService.getStats();
            res.json(stats);
        } catch (error) {
            debug("Error getting mapping stats:", error);
            res.status(500).json({ error: "Failed to get mapping stats" });
        }
    }

    /**
     * Get all annotations across all documents
     */
    private async getAllAnnotations(
        req: Request,
        res: Response,
    ): Promise<void> {
        try {
            const annotations = await this.pdfService.getAllAnnotations();
            res.json(annotations);
        } catch (error) {
            debug("Error getting all annotations:", error);
            res.status(500).json({ error: "Failed to get all annotations" });
        }
    }

    /**
     * Search annotations by content
     */
    private async searchAnnotations(
        req: Request,
        res: Response,
    ): Promise<void> {
        try {
            const query = req.query.q as string;
            if (!query) {
                res.status(400).json({ error: "Search query required" });
                return;
            }

            const results = await this.pdfService.searchAnnotations(query);
            res.json(results);
        } catch (error) {
            debug("Error searching annotations:", error);
            res.status(500).json({ error: "Failed to search annotations" });
        }
    }
}
