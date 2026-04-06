var _ = require("underscore");

var promises = require("./promises");
var documents = require("./documents");
var htmlPaths = require("./styles/html-paths");
var results = require("./results");
var images = require("./images");
var Html = require("./html");
var writers = require("./writers");

exports.DocumentConverter = DocumentConverter;


function DocumentConverter(options) {
    return {
        convertToHtml: function(element) {
            var comments = _.indexBy(
                element.type === documents.types.document ? element.comments : [],
                "commentId"
            );
            var conversion = new DocumentConversion(options, comments);
            return conversion.convertToHtml(element);
        }
    };
}

function DocumentConversion(options, comments) {
    var noteNumber = 1;

    var noteReferences = [];

    var referencedComments = [];

    options = _.extend({ignoreEmptyParagraphs: true}, options);
    var idPrefix = options.idPrefix === undefined ? "" : options.idPrefix;
    var ignoreEmptyParagraphs = options.ignoreEmptyParagraphs;

    var defaultParagraphStyle = htmlPaths.topLevelElement("p");

    var styleMap = options.styleMap || [];

    var openCommentRanges = [];

    function convertToHtml(document) {
        var messages = [];

        var html = elementToHtml(document, messages, {});

        var deferredNodes = [];
        walkHtml(html, function(node) {
            if (node.type === "deferred") {
                deferredNodes.push(node);
            }
        });
        var deferredValues = {};
        return promises.mapSeries(deferredNodes, function(deferred) {
            return deferred.value().then(function(value) {
                deferredValues[deferred.id] = value;
            });
        }).then(function() {
            function replaceDeferred(nodes) {
                return flatMap(nodes, function(node) {
                    if (node.type === "deferred") {
                        return deferredValues[node.id];
                    } else if (node.children) {
                        return [
                            _.extend({}, node, {
                                children: replaceDeferred(node.children)
                            })
                        ];
                    } else {
                        return [node];
                    }
                });
            }
            var writer = writers.writer({
                prettyPrint: options.prettyPrint,
                outputFormat: options.outputFormat
            });
            Html.write(writer, Html.simplify(replaceDeferred(html)));
            return new results.Result(writer.asString(), messages);
        });
    }

    function convertElements(elements, messages, options) {
        var result = [];
        var i = 0;
        while (i < elements.length) {
            var element = elements[i];
            if (element.type === "commentRangeStart") {
                var markAttrs = { 'data-mark-id': element.commentId };
                if (element.customAttributes && element.customAttributes["data-tracker"]) {
                    markAttrs["data-tracker"] = element.customAttributes["data-tracker"];
                }
                // Buffer elements until matching commentRangeEnd, handling nesting
                var buffer = [];
                var nesting = 0;
                i++;
                while (i < elements.length) {
                    if (elements[i].type === "commentRangeStart" && elements[i].commentId === element.commentId) {
                        nesting++;
                    }
                    if (elements[i].type === "commentRangeEnd" && elements[i].commentId === element.commentId) {
                        if (nesting === 0) break;
                        nesting--;
                    }
                    buffer.push(elements[i]);
                    i++;
                }
                // Recursively convert buffered elements and separate out <dl> comments
                var markedContent = convertElements(buffer, messages, options);
                var markChildren = [];
                var nestedCommentDls = [];
                markedContent.forEach(function(child) {
                    if (
                        child &&
                        child.type === 'element' &&
                        child.tag === 'dl' &&
                        child.attributes &&
                        child.attributes.class === 'comment'
                    ) {
                        // Collect all <dl> elements (parent and nested)
                        nestedCommentDls.push(child);
                    } else {
                        markChildren.push(child);
                    }
                });

                result.push(Html.freshElement('mark', markAttrs, markChildren));
                // Output <dl> comment at the end for this comment range
                if (i < elements.length && elements[i].type === "commentRangeEnd" && elements[i].commentId === element.commentId) {
                    var comment = comments[element.commentId];
                    var author = comment ? (comment.authorName || comment.authorInitials || '') : '';
                    var bodyText = comment ? extractTextFromElements(comment.body) : '';
                    var children = [];
                    if (author) {
                        children.push(Html.freshElement('dt', {}, [Html.text(author)]));
                    }
                    children.push(Html.freshElement('dd', {}, [Html.text(bodyText)]));
                    var dlAttrs = { class: 'comment', 'data-mark-reference': element.commentId };
                    if (element.customAttributes && element.customAttributes["data-tracker"]) {
                        dlAttrs["data-tracker"] = element.customAttributes["data-tracker"];
                    }
                    result.push(Html.freshElement('dl', dlAttrs, children));
                    i++; // Skip the commentRangeEnd
                    // Output <dl> for nested comments (after the current <dl>)
                    nestedCommentDls.forEach(function(dl) {
                        if (dl.attributes['data-mark-reference'] !== String(element.commentId)) {
                            result.push(dl);
                        }
                    });
                }
            } else if (element.type === "commentRangeEnd") {
                // Output <dl> for this commentId if not already output
                var comment = comments[element.commentId];
                var author = comment ? (comment.authorName || comment.authorInitials || '') : '';
                var bodyText = comment ? extractTextFromElements(comment.body) : '';
                var children = [];
                if (author) {
                    children.push(Html.freshElement('dt', {}, [Html.text(author)]));
                }
                children.push(Html.freshElement('dd', {}, [Html.text(bodyText)]));
                var dlAttrs = { class: 'comment', 'data-mark-reference': element.commentId };
                if (element.customAttributes && element.customAttributes["data-tracker"]) {
                    dlAttrs["data-tracker"] = element.customAttributes["data-tracker"];
                }
                result.push(Html.freshElement('dl', dlAttrs, children));
                i++;
            } else {
                result = result.concat(elementToHtml(element, messages, options));
                i++;
            }
        }
        return result;
    }

    function elementToHtml(element, messages, options) {
        if (!options) throw new Error("options not set");
        // Only handle <sup> and <dl> in this function now
        if (element.type === "commentRangeStart" || element.type === "commentRangeEnd") {
            return [];
        }
        var handler = elementConverters[element.type];
        return handler ? handler(element, messages, options) : [];
    }

    function convertParagraph(element, messages, options) {
        const wrapperAttributes = Object.assign({}, element.customAttributes);
        return htmlPathForParagraph(element, messages).wrap(function() {
            var content = convertElements(element.children, messages, options);
            if (ignoreEmptyParagraphs) {
                return content;
            } else {
                return [Html.forceWrite].concat(content);
            }
        }, wrapperAttributes);
    }

    function htmlPathForParagraph(element, messages) {
        var style = findStyle(element);
        if (style) {
            return style.to;
        } else {
            if (element.styleId) {
                messages.push(unrecognisedStyleWarning("paragraph", element));
            }
            return defaultParagraphStyle;
        }
    }

    function convertRun(run, messages, options) {
        var attrs = Object.assign({}, run.customAttributes);
        if (run.movedFrom) {
            attrs['data-change'] = 'moved-from';
            if (run.moveChange) {
                if (run.moveChange.author) attrs['data-author'] = run.moveChange.author;
                if (run.moveChange.date) attrs['data-date'] = run.moveChange.date;
                if (run.moveChange.name) {
                    attrs['data-move-id'] = run.moveChange.name;
                } else if (run.moveChange.id) {
                    attrs['data-move-id'] = run.moveChange.id;
                }
            }
            return [Html.freshElement('del', attrs, convertElements(run.children, messages, options))];
        }
        if (run.movedTo) {
            attrs['data-change'] = 'moved-to';
            if (run.moveChange) {
                if (run.moveChange.author) attrs['data-author'] = run.moveChange.author;
                if (run.moveChange.date) attrs['data-date'] = run.moveChange.date;
                if (run.moveChange.name) {
                    attrs['data-move-id'] = run.moveChange.name;
                } else if (run.moveChange.id) {
                    attrs['data-move-id'] = run.moveChange.id;
                }
            }
            return [Html.freshElement('ins', attrs, convertElements(run.children, messages, options))];
        }
        // For normal runs, always include customAttributes
        return [Html.freshElement('span', attrs, convertElements(run.children, messages, options))];
    }

    function findHtmlPathForRunProperty(elementType, defaultTagName) {
        var path = findHtmlPath({type: elementType});
        if (path) {
            return path;
        } else if (defaultTagName) {
            return htmlPaths.element(defaultTagName, {}, {fresh: false});
        } else {
            return htmlPaths.empty;
        }
    }

    function findHtmlPath(element, defaultPath) {
        var style = findStyle(element);
        return style ? style.to : defaultPath;
    }

    function findStyle(element) {
        for (var i = 0; i < styleMap.length; i++) {
            if (styleMap[i].from.matches(element)) {
                return styleMap[i];
            }
        }
    }

    function recoveringConvertImage(convertImage) {
        return function(image, messages) {
            return promises.attempt(function() {
                return convertImage(image, messages);
            }).caught(function(error) {
                messages.push(results.error(error));
                return [];
            });
        };
    }

    function noteHtmlId(note) {
        return referentHtmlId(note.noteType, note.noteId);
    }

    function noteRefHtmlId(note) {
        return referenceHtmlId(note.noteType, note.noteId);
    }

    function referentHtmlId(referenceType, referenceId) {
        return htmlId(referenceType + "-" + referenceId);
    }

    function referenceHtmlId(referenceType, referenceId) {
        return htmlId(referenceType + "-ref-" + referenceId);
    }

    function htmlId(suffix) {
        return idPrefix + suffix;
    }

    var defaultTablePath = htmlPaths.elements([
        htmlPaths.element("table", {}, {fresh: true})
    ]);

    function convertTable(element, messages, options) {
        var attrs = Object.assign({}, element.customAttributes);
        console.log('[mammoth] convertTable customAttributes:', element.customAttributes);
        return findHtmlPath(element, defaultTablePath).wrap(function() {
            return convertTableChildren(element, messages, options);
        }, attrs);
    }

    function convertTableChildren(element, messages, options) {
        var bodyIndex = _.findIndex(element.children, function(child) {
            return !child.type === documents.types.tableRow || !child.isHeader;
        });
        if (bodyIndex === -1) {
            bodyIndex = element.children.length;
        }
        var children;
        if (bodyIndex === 0) {
            children = convertElements(
                element.children,
                messages,
                _.extend({}, options, {isTableHeader: false})
            );
        } else {
            var headRows = convertElements(
                element.children.slice(0, bodyIndex),
                messages,
                _.extend({}, options, {isTableHeader: true})
            );
            var bodyRows = convertElements(
                element.children.slice(bodyIndex),
                messages,
                _.extend({}, options, {isTableHeader: false})
            );
            children = [
                Html.freshElement("thead", {}, headRows),
                Html.freshElement("tbody", {}, bodyRows)
            ];
        }
        return [Html.forceWrite].concat(children);
    }

    function convertTableRow(element, messages, options) {
        var attrs = Object.assign({}, element.customAttributes);
        console.log('[mammoth] convertTableRow customAttributes:', element.customAttributes);
        var children = convertElements(element.children, messages, options);
        return [Html.freshElement("tr", attrs, [Html.forceWrite].concat(children))];
    }

    function convertTableCell(element, messages, options) {
        var tagName = options.isTableHeader ? "th" : "td";
        var attrs = Object.assign({}, element.customAttributes);
        if (element.colSpan !== 1) {
            attrs.colspan = element.colSpan.toString();
        }
        if (element.rowSpan !== 1) {
            attrs.rowspan = element.rowSpan.toString();
        }
        console.log('[mammoth] convertTableCell customAttributes:', element.customAttributes);
        var children = convertElements(element.children, messages, options);
        return [Html.freshElement(tagName, attrs, [Html.forceWrite].concat(children))];
    }

    function extractTextFromElements(elements) {
        if (!elements) return '';
        if (typeof elements === 'string') return elements;
        if (!Array.isArray(elements)) elements = [elements];
        return elements.map(function(element) {
            if (element.type === 'text') return element.value;
            if (element.children) return extractTextFromElements(element.children);
            return '';
        }).join('');
    }

    function convertCommentReference(reference, messages, options) {
        return findHtmlPath(reference, htmlPaths.ignore).wrap(function() {
            var comment = comments[reference.commentId];
            if (!comment) return [];
            var author = comment.authorName || comment.authorInitials || '';
            var bodyText = extractTextFromElements(comment.body);
            var children = [];
            if (author) {
                children.push(Html.freshElement('dt', {}, [Html.text(author)]));
            }
            children.push(Html.freshElement('dd', {}, [Html.text(bodyText)]));
            var supAttrs = Object.assign(
                { 'data-comment-id': reference.commentId, 'data-comment-reference': reference.commentId },
                reference.customAttributes || {}
            );
            // Return <sup> marker and <dl class="comment"> as siblings
            return [
                Html.freshElement('sup', supAttrs, [Html.text('[' + reference.commentId + ']')]),
                Html.freshElement('dl', { class: 'comment' }, children)
            ];
        });
    }

    function convertComment(referencedComment, messages, options) {
        // TODO: remove duplication with note references

        var label = referencedComment.label;
        var comment = referencedComment.comment;
        var body = convertElements(comment.body, messages, options).concat([
            Html.nonFreshElement("p", {}, [
                Html.text(" "),
                Html.freshElement("a", {"href": "#" + referenceHtmlId("comment", comment.commentId)}, [
                    Html.text("↑")
                ])
            ])
        ]);

        return [
            Html.freshElement(
                "dt",
                {"id": referentHtmlId("comment", comment.commentId)},
                [Html.text("Comment " + label)]
            ),
            Html.freshElement("dd", {}, body)
        ];
    }

    function convertBreak(element, messages, options) {
        return htmlPathForBreak(element).wrap(function() {
            return [];
        });
    }

    function htmlPathForBreak(element) {
        var style = findStyle(element);
        if (style) {
            return style.to;
        } else if (element.breakType === "line") {
            return htmlPaths.topLevelElement("br");
        } else {
            return htmlPaths.empty;
        }
    }

    var elementConverters = {
        "document": function(document, messages, options) {
            var children = convertElements(document.children, messages, options);
            var notes = noteReferences.map(function(noteReference) {
                return document.notes.resolve(noteReference);
            });
            var notesNodes = convertElements(notes, messages, options);
            return children.concat([
                Html.freshElement("ol", {}, notesNodes),
                Html.freshElement("dl", {}, flatMap(referencedComments, function(referencedComment) {
                    return convertComment(referencedComment, messages, options);
                }))
            ]);
        },
        "paragraph": convertParagraph,
        "run": convertRun,
        "text": function(element, messages, options) {
            return [Html.text(element.value)];
        },
        "tab": function(element, messages, options) {
            return [Html.text("\t")];
        },
        "hyperlink": function(element, messages, options) {
            var href = element.anchor ? "#" + htmlId(element.anchor) : element.href;
            var attributes = {href: href};
            if (element.targetFrame != null) {
                attributes.target = element.targetFrame;
            }

            var children = convertElements(element.children, messages, options);
            return [Html.nonFreshElement("a", attributes, children)];
        },
        "checkbox": function(element) {
            var attributes = {type: "checkbox"};
            if (element.checked) {
                attributes["checked"] = "checked";
            }
            return [Html.freshElement("input", attributes)];
        },
        "bookmarkStart": function(element, messages, options) {
            var anchor = Html.freshElement("a", {
                id: htmlId(element.name)
            }, [Html.forceWrite]);
            return [anchor];
        },
        "noteReference": function(element, messages, options) {
            noteReferences.push(element);
            var anchor = Html.freshElement("a", {
                href: "#" + noteHtmlId(element),
                id: noteRefHtmlId(element)
            }, [Html.text("[" + (noteNumber++) + "]")]);

            return [Html.freshElement("sup", {}, [anchor])];
        },
        "note": function(element, messages, options) {
            var children = convertElements(element.body, messages, options);
            var backLink = Html.elementWithTag(htmlPaths.element("p", {}, {fresh: false}), [
                Html.text(" "),
                Html.freshElement("a", {href: "#" + noteRefHtmlId(element)}, [Html.text("↑")])
            ]);
            var body = children.concat([backLink]);

            return Html.freshElement("li", {id: noteHtmlId(element)}, body);
        },
        "commentReference": function() { return []; },
        "comment": function() { return []; },
        "image": deferredConversion(recoveringConvertImage(options.convertImage || images.dataUri)),
        "table": convertTable,
        "tableRow": convertTableRow,
        "tableCell": convertTableCell,
        "break": convertBreak,
        "ins": function(element, messages, options) {
            var children = convertElements(element.children, messages, options);
            var attrs = Object.assign({}, element.customAttributes);
            // Always ensure data-tracker is present if in customAttributes
            if (element.customAttributes && element.customAttributes["data-tracker"]) {
                attrs["data-tracker"] = element.customAttributes["data-tracker"];
            }
            return [Html.freshElement("ins", attrs, children)];
        },
        "del": function(element, messages, options) {
            var children = convertElements(element.children, messages, options);
            var attrs = Object.assign({}, element.customAttributes);
            // Always ensure data-tracker is present if in customAttributes
            if (element.customAttributes && element.customAttributes["data-tracker"]) {
                attrs["data-tracker"] = element.customAttributes["data-tracker"];
            }
            return [Html.freshElement("del", attrs, children)];
        },
        section: function(element, messages, options) {
            // Copy all customAttributes as HTML attributes
            var attrs = Object.assign({}, element.customAttributes);
            return [Html.freshElement("section", attrs, convertElements(element.children, messages, options))];
        }
    };
    return {
        convertToHtml: convertToHtml
    };
}

var deferredId = 1;

function deferredConversion(func) {
    return function(element, messages, options) {
        return [
            {
                type: "deferred",
                id: deferredId++,
                value: function() {
                    return func(element, messages, options);
                }
            }
        ];
    };
}

function unrecognisedStyleWarning(type, element) {
    return results.warning(
        "Unrecognised " + type + " style: '" + element.styleName + "'" +
        " (Style ID: " + element.styleId + ")"
    );
}

function flatMap(values, func) {
    return _.flatten(values.map(func), true);
}

function walkHtml(nodes, callback) {
    nodes.forEach(function(node) {
        callback(node);
        if (node.children) {
            walkHtml(node.children, callback);
        }
    });
}

var commentAuthorLabel = exports.commentAuthorLabel = function commentAuthorLabel(comment) {
    return comment.authorInitials || "";
};
