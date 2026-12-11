import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';

export interface FrontendStackProps extends cdk.StackProps {
  /** Folder with the built frontend (`npm run build` in frontend/). */
  distPath: string;
}

/**
 * The React frontend: a private S3 bucket served through CloudFront.
 * Separate from DcnStack so deploying the website never touches the backend.
 * The site calls the API Gateway directly, so its address (FrontendUrl output) must be listed in
 * "frontendOrigins" in cdk.json, which sets CORS on the gateway and the Users service origin check.
 */
export class FrontendStack extends cdk.Stack {
  /** The distribution's comment: the kill switch and its website watcher find the distribution by it. */
  static readonly COMMENT = 'DCN G4 frontend';
  public readonly distribution: cloudfront.Distribution;

  constructor(scope: Construct, id: string, props: FrontendStackProps) {
    super(scope, id, props);

    const bucket = new s3.Bucket(this, 'SiteBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, // only CloudFront can read it (OAC)
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY, // academic project
      autoDeleteObjects: true,
    });

    // Single-page app: unknown paths like /events or /admin must return index.html so React Router
    // can render them. A missing key comes back from S3 as 403 because CloudFront cannot list the bucket.
    const spaFallback = (httpStatus: number): cloudfront.ErrorResponse => ({
      httpStatus, responseHttpStatus: 200, responsePagePath: '/index.html', ttl: cdk.Duration.seconds(0),
    });

    this.distribution = new cloudfront.Distribution(this, 'SiteDistribution', {
      comment: FrontendStack.COMMENT,
      defaultRootObject: 'index.html',
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(bucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
        compress: true,
      },
      errorResponses: [spaFallback(403), spaFallback(404)],
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100, // cheapest edge locations (EU + North America)
    });

    // Hashed build files never change, so browsers may keep them for a year.
    const assets = new s3deploy.BucketDeployment(this, 'DeployAssets', {
      sources: [s3deploy.Source.asset(props.distPath, { exclude: ['index.html'] })],
      destinationBucket: bucket,
      exclude: ['index.html'], // so pruning here never deletes it
      cacheControl: [s3deploy.CacheControl.fromString('public, max-age=31536000, immutable')],
      memoryLimit: 512,
    });
    // index.html names the current hashed files: always revalidate it, and clear it from the CDN.
    const html = new s3deploy.BucketDeployment(this, 'DeployIndex', {
      sources: [s3deploy.Source.asset(props.distPath, { exclude: ['*', '!index.html'] })],
      destinationBucket: bucket,
      prune: false,
      cacheControl: [s3deploy.CacheControl.noCache()],
      distribution: this.distribution,
      distributionPaths: ['/', '/index.html'],
      memoryLimit: 512,
    });
    html.node.addDependency(assets); // upload new assets before pointing index.html at them

    new cdk.CfnOutput(this, 'FrontendUrl', { value: `https://${this.distribution.distributionDomainName}` });
    new cdk.CfnOutput(this, 'FrontendBucket', { value: bucket.bucketName });
    new cdk.CfnOutput(this, 'DistributionId', { value: this.distribution.distributionId });
  }
}
