/**
 * External model for the SAP Cloud for Customer (C4C) OData API.
 *
 * This mirrors the relevant subset of the standard C4C service
 *   /sap/c4c/odata/v1/c4codataapi
 * It is consumed as a remote service - no tables are created for it.
 * Connectivity is configured under `cds.requires.C4C_ODATA` in package.json
 * and resolved at runtime via a destination.
 */
@cds.external
@path: '/sap/c4c/odata/v1/c4codataapi'
service C4C_ODATA {

  /** Corporate accounts maintained in C4C. */
  entity CorporateAccountCollection {
    key ObjectID            : String(70);
        AccountID           : String(60);
        Name                : String(255);
        RoleCode            : String(10);
        RoleCodeText        : String(60);
        LifeCycleStatusCode : String(10);
        CountryCode         : String(3);
        City                : String(60);
        EntityLastChangedOn : Timestamp;
        // Navigation to the account's attachment folder.
        CorporateAccountAttachmentFolder : Association to many CorporateAccountAttachmentFolderCollection
                                    on CorporateAccountAttachmentFolder.ParentObjectID = ObjectID;
  }

  /** Attachments (documents) linked to a corporate account. */
  entity CorporateAccountAttachmentFolderCollection {
    key ObjectID        : String(70);
        ParentObjectID  : String(70);
        AccountID       : String(60);
        Name            : String(255);   // file name
        CategoryCode    : String(10);
        TypeCode        : String(10);
        TypeCodeText    : String(120);
        MimeType        : String(120);
        DocumentLink    : String(1024);  // URL to download binary
        Binary          : LargeBinary;   // base64 content (when requested)
        SizeInkB        : Decimal(15, 2);
        CreatedOn       : Timestamp;
        CreatedBy       : String(120);
  }

  /** Sales-area data of a corporate account (used to filter by sales org). */
  entity CorporateAccountSalesDataCollection {
    key ObjectID              : String(70);
        ParentObjectID        : String(70);   // the account's ObjectID
        AccountID             : String(60);
        SalesOrganisationID   : String(40);
        SalesOrganisationName : String(120);
        DistributionChannelCode : String(10);
        DivisionCode          : String(10);
  }

  // ---- Opportunities + their attachments ------------------------------

  /** Opportunities maintained in C4C. */
  entity OpportunityCollection {
    key ObjectID            : String(70);
        ID                  : String(35);    // human opportunity id
        Name                : String(255);
        LifeCycleStatusCode : String(10);
        AccountID           : String(60);
        AccountName         : String(255);
        EntityLastChangedOn : Timestamp;
        OpportunityAttachmentFolder : Association to many OpportunityAttachmentFolderCollection
                                        on OpportunityAttachmentFolder.ParentObjectID = ObjectID;
  }

  /** Attachments (documents) linked to an opportunity. */
  entity OpportunityAttachmentFolderCollection {
    key ObjectID        : String(70);
        ParentObjectID  : String(70);    // the opportunity's ObjectID
        Name            : String(255);   // file name
        CategoryCode    : String(10);
        TypeCode        : String(10);
        TypeCodeText    : String(120);
        MimeType        : String(120);
        DocumentLink    : String(1024);
        Binary          : LargeBinary;   // base64 content (when requested)
        SizeInkB        : Decimal(15, 2);
        CreatedOn       : Timestamp;
        CreatedBy       : String(120);
  }

  // ---- Sales quotes + their attachments -------------------------------

  /** Sales quotes maintained in C4C. */
  entity SalesQuoteCollection {
    key ObjectID            : String(70);
        ID                  : String(35);    // human sales-quote id
        Name                : String(255);
        LifeCycleStatusCode : String(10);
        AccountID           : String(60);
        AccountName         : String(255);
        EntityLastChangedOn : Timestamp;
        SalesQuoteAttachmentFolder : Association to many SalesQuoteAttachmentFolderCollection
                                       on SalesQuoteAttachmentFolder.ParentObjectID = ObjectID;
  }

  /** Attachments (documents) linked to a sales quote. */
  entity SalesQuoteAttachmentFolderCollection {
    key ObjectID        : String(70);
        ParentObjectID  : String(70);    // the sales quote's ObjectID
        Name            : String(255);   // file name
        CategoryCode    : String(10);
        TypeCode        : String(10);
        TypeCodeText    : String(120);
        MimeType        : String(120);
        DocumentLink    : String(1024);
        Binary          : LargeBinary;   // base64 content (when requested)
        SizeInkB        : Decimal(15, 2);
        CreatedOn       : Timestamp;
        CreatedBy       : String(120);
  }
}
